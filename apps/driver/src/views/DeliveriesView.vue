<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  createAdaptiveRefresh,
  operationalPollingEnabled,
  operationalPollingIntervalMs,
  type AdaptiveRefreshController,
  type RefreshRunContext,
} from '@delivery/shared'
import { formatBRL, isPaidOnline, type PaymentMethod } from '@delivery/shared/constants'
import { api } from '../lib/api'
import { pushHealth, subscribePushHealth } from '../lib/push'

const PickupQrScanner = defineAsyncComponent(() => import('../components/PickupQrScanner.vue'))

/**
 * OPS-EXCEPTIONS-01 phase 10: the Driver active-work screen, task-centric over the unified core.
 *
 * A card is a fulfillment task the Driver holds under an ACTIVE assignment. READY tasks are
 * collected at the source (grouped by job, since pickup is one custody transfer per job); ACTIVE
 * tasks are delivered to the customer. Problems (attempt failures, unsafe, cargo damage,
 * cannot-continue), address changes and rescue transfers act on the task or its job. Returns are
 * the Driver's open return obligations. All actions call the unified job/task/custody endpoints.
 */

type Incident = { id: string; family: string; type: string; visibility: string; currentDeadlineAt: string | null; isOriginDriver: boolean }
type AddressChange = { id: string; status: string; proposedDriverPayCents: number }
type ActiveTask = {
  taskId: string
  orderId: string
  jobId: string
  jobStatus: string
  assignmentId: string
  status: 'READY' | 'ACTIVE'
  origin: string
  fulfillment: 'DELIVERY' | 'PICKUP'
  pickupSource: 'STORE' | 'DRIVER'
  pickupMode: 'CLICK' | 'QR' | 'NONE' | null
  custodyHeld: boolean
  arrivedDestination: boolean
  payCents: number
  paymentMethod: PaymentMethod
  totalCents: number
  changeForCents: number | null
  deliveryFeeCents: number | null
  note: string | null
  storeName: string
  storeAddressText: string
  storeLat: number
  storeLng: number
  storePhone: string
  customerName: string
  customerPhone: string | null
  destAddressText: string | null
  destAddressReference: string | null
  destLat: number | null
  destLng: number | null
  incident: Incident | null
  addressChange: AddressChange | null
  rescue: {
    transferId: string
    status: 'ASSIGNED' | 'ARRIVED'
    pickupPoint: { lat: number; lng: number }
    sourceUnavailableAfter: string | null
  } | null
}
type ReturnCard = {
  obligationId: string
  taskId: string
  orderId: string
  status: string
  storeName: string
  storeAddressText: string
  driverReturnedAt: string | null
  totalPayCents: number | null
}
type PickupProof = { mode: 'CLICK' | 'QR' | 'NONE'; pin: string; qrToken: string | null; qrExpiresAt: string | null }
type RescueSource = { transferId: string; status: 'ASSIGNED' | 'ARRIVED'; taskCount: number; storeName: string }
type RescueProof = { code: string; qrToken: string; qrExpiresAt: string }

const active = ref<ActiveTask[]>([])
const returns = ref<ReturnCard[]>([])
const rescueSources = ref<RescueSource[]>([])
const nextCursor = ref<string | null>(null)
const loadingMore = ref(false)
const error = ref('')
const busy = ref<string | null>(null)
const now = ref(Date.now())
const pickupProofs = ref<Record<string, PickupProof>>({})
const deliveryCodes = ref<Record<string, string>>({})
const rescueCodes = ref<Record<string, string>>({})
const rescueProofs = ref<Record<string, RescueProof>>({})
const damageCategories = ref<Record<string, string>>({})
const damageNotes = ref<Record<string, string>>({})
const damageFiles = ref<Record<string, File[]>>({})
const damageDrafts = new Map<string, string>()
const damageUploadedSlots = new Map<string, Set<number>>()
const scanning = ref<
  | { kind: 'STORE'; jobId: string }
  | { kind: 'RESCUE'; transferId: string }
  | null
>(null)
let coordinator: AdaptiveRefreshController | undefined
let disposeHealth: (() => void) | undefined
let clockTimer: ReturnType<typeof setInterval> | undefined
const pollingEnabled = operationalPollingEnabled(import.meta.env.VITE_DISABLE_POLLING)
const pollingIntervalMs = operationalPollingIntervalMs(import.meta.env.VITE_OPERATIONAL_POLL_INTERVAL_MS)
function refresh(): Promise<void> {
  return coordinator?.refresh() ?? Promise.resolve()
}

async function load(ctx: RefreshRunContext): Promise<void> {
  try {
    const snapshot = await api<{
      active: ActiveTask[]
      returns: ReturnCard[]
      rescueSources: RescueSource[]
      nextCursor: string | null
    }>('/driver/operations')
    if (ctx.isStale()) return
    active.value = snapshot.active
    returns.value = snapshot.returns
    rescueSources.value = snapshot.rescueSources ?? []
    nextCursor.value = snapshot.nextCursor ?? null
  } catch (e) {
    if (!ctx.isStale()) error.value = e instanceof Error ? e.message : 'Erro'
  }
}

function appendUnique<T>(current: T[], incoming: T[], keyOf: (item: T) => string): T[] {
  const known = new Set(current.map(keyOf))
  return [...current, ...incoming.filter((item) => !known.has(keyOf(item)))]
}

async function loadMore(): Promise<void> {
  const cursor = nextCursor.value
  if (!cursor || loadingMore.value) return
  loadingMore.value = true
  error.value = ''
  try {
    const snapshot = await api<{
      active: ActiveTask[]
      returns: ReturnCard[]
      rescueSources: RescueSource[]
      nextCursor: string | null
    }>(`/driver/operations?cursor=${encodeURIComponent(cursor)}`)
    if (nextCursor.value !== cursor) return
    active.value = appendUnique(active.value, snapshot.active, (task) => task.taskId)
    returns.value = appendUnique(returns.value, snapshot.returns, (item) => item.obligationId)
    rescueSources.value = appendUnique(
      rescueSources.value,
      snapshot.rescueSources,
      (source) => source.transferId,
    )
    nextCursor.value = snapshot.nextCursor
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Não foi possível carregar mais operações.'
  } finally {
    loadingMore.value = false
  }
}

function onPush(event: Event) {
  const detail = (event as CustomEvent<{ topic?: string }>).detail
  if (detail?.topic === 'driver-deliveries' || detail?.topic === 'order-conversations') void refresh()
}

onMounted(() => {
  coordinator = createAdaptiveRefresh({ load, intervalMs: pollingIntervalMs, pollingEnabled, pushHealth })
  void coordinator.start()
  disposeHealth = subscribePushHealth(() => coordinator?.syncHealth())
  window.addEventListener('delivery:push', onPush)
  clockTimer = setInterval(() => { now.value = Date.now() }, 1000)
})
onBeforeUnmount(() => {
  coordinator?.dispose()
  disposeHealth?.()
  clearInterval(clockTimer)
  window.removeEventListener('delivery:push', onPush)
})

const rid = () => crypto.randomUUID()

async function run(key: string, fn: () => Promise<unknown>, fallback: string) {
  if (busy.value) return
  busy.value = key
  error.value = ''
  try {
    await fn()
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : fallback
  } finally {
    busy.value = null
  }
}

async function foregroundLocation() {
  const position = await new Promise<GeolocationPosition>((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 10_000 }))
  return { lat: position.coords.latitude, lng: position.coords.longitude, accuracyM: position.coords.accuracy, sampleTimestamp: new Date(position.timestamp).toISOString() }
}

// --- Pickup (per job) ---
async function loadPickupProof(jobId: string) {
  await run(jobId, async () => { pickupProofs.value[jobId] = await api<PickupProof>(`/driver/delivery-jobs/${jobId}/pickup-proof`) }, 'Não foi possível carregar a confirmação de coleta.')
}
async function collect(jobId: string) {
  await run(jobId, () => api(`/driver/delivery-jobs/${jobId}/collect`, { method: 'POST' }).then(() => { delete pickupProofs.value[jobId] }), 'Não foi possível confirmar a coleta.')
}
async function consumeQr(token: string) {
  const target = scanning.value
  scanning.value = null
  if (!target) return
  if (target.kind === 'STORE') {
    await run(target.jobId, () => api('/driver/delivery-jobs/pickup-qr', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }).then(() => { delete pickupProofs.value[target.jobId] }), 'QR inválido ou expirado.')
    return
  }
  await run(target.transferId, async () => api(
    `/driver/rescue-transfers/${target.transferId}/complete`,
    {
      method: 'POST',
      body: JSON.stringify({
        method: 'QR',
        token,
        location: await foregroundLocation(),
        requestId: rid(),
      }),
    },
  ), 'QR de resgate inválido ou expirado.')
}
async function arriveStore(jobId: string) {
  await run(jobId, async () => api(`/driver/delivery-jobs/${jobId}/arrive-store`, {
    method: 'POST',
    body: JSON.stringify({ location: await foregroundLocation(), requestId: rid() }),
  }), 'Não foi possível confirmar a chegada à loja.')
}
async function arriveDestination(t: ActiveTask) {
  await run(t.taskId, async () => api(`/driver/fulfillment-tasks/${t.taskId}/arrive-destination`, {
    method: 'POST',
    body: JSON.stringify({ location: await foregroundLocation(), requestId: rid() }),
  }), 'Não foi possível confirmar a chegada ao destino.')
}

// --- Delivery (per task) ---
async function deliver(t: ActiveTask) {
  const code = deliveryCodes.value[t.taskId] ?? ''
  if (!/^\d{6}$/.test(code)) return
  await run(t.taskId, () => api(`/driver/fulfillment-tasks/${t.taskId}/deliver`, { method: 'POST', body: JSON.stringify({ code }) }).then(() => { delete deliveryCodes.value[t.taskId] }), 'Código inválido ou confirmação indisponível.')
}
async function reportProblem(t: ActiveTask, reason: string) {
  if (!reason) return
  if (reason === 'UNSAFE_DELIVERY') {
    const note = prompt('Relato privado de segurança:')?.trim()
    if (!note) return
    await run(t.taskId, () => api(`/driver/fulfillment-tasks/${t.taskId}/unsafe`, { method: 'POST', body: JSON.stringify({ note, requestId: rid() }) }), 'Não foi possível registrar.')
    return
  }
  await run(t.taskId, async () => api(`/driver/fulfillment-tasks/${t.taskId}/delivery-attempt`, { method: 'POST', body: JSON.stringify({ reason, location: await foregroundLocation(), requestId: rid() }) }), 'Não foi possível registrar o problema.')
}
function selectDamageEvidence(taskId: string, event: Event) {
  const input = event.target as HTMLInputElement
  const selected = [...(input.files ?? [])].slice(0, 3)
  const invalid = selected.length < 1 || selected.some((file) =>
    !['image/jpeg', 'image/png', 'image/webp'].includes(file.type)
    || file.size > 5 * 1024 * 1024)
  if (invalid) {
    error.value = 'Envie de 1 a 3 fotos JPEG, PNG ou WebP de no máximo 5 MiB cada.'
    input.value = ''
    damageFiles.value[taskId] = []
    return
  }
  damageFiles.value[taskId] = selected
  damageDrafts.delete(taskId)
  damageUploadedSlots.delete(taskId)
}
async function reportDamage(t: ActiveTask) {
  const damageCategory = damageCategories.value[t.taskId]
  const files = damageFiles.value[t.taskId] ?? []
  if (!damageCategory || files.length < 1) return
  await run(t.taskId, async () => {
    let draftId = damageDrafts.get(t.taskId)
    if (!draftId) {
      const draft = await api<{ id: string }>(`/driver/fulfillment-tasks/${t.taskId}/incident-drafts`, {
        method: 'POST',
        body: JSON.stringify({
          damageCategory,
          ...(damageNotes.value[t.taskId]?.trim()
            ? { note: damageNotes.value[t.taskId]!.trim() }
            : {}),
        }),
      })
      draftId = draft.id
      damageDrafts.set(t.taskId, draftId)
    }
    const uploaded = damageUploadedSlots.get(t.taskId) ?? new Set<number>()
    damageUploadedSlots.set(t.taskId, uploaded)
    for (const [index, file] of files.entries()) {
      const slot = index + 1
      if (uploaded.has(slot)) continue
      await api(`/incident-drafts/${draftId}/evidence/${slot}`, {
        method: 'PUT',
        headers: { 'Content-Type': file.type },
        body: file,
      })
      uploaded.add(slot)
    }
    await api(`/incident-drafts/${draftId}/submit`, { method: 'POST' })
    delete damageCategories.value[t.taskId]
    delete damageNotes.value[t.taskId]
    delete damageFiles.value[t.taskId]
    damageDrafts.delete(t.taskId)
    damageUploadedSlots.delete(t.taskId)
  }, 'Não foi possível registrar a avaria.')
}
async function resumeIncident(t: ActiveTask) {
  if (!t.incident) return
  await run(t.taskId, () => api(`/driver/incidents/${t.incident!.id}/resume`, { method: 'POST' }), 'Não foi possível retomar.')
}
async function failIncident(t: ActiveTask) {
  if (!t.incident) return
  await run(t.taskId, () => api(`/driver/incidents/${t.incident!.id}/fail`, { method: 'POST' }), 'Não foi possível encerrar.')
}

// --- Job-level interruption + rescue ---
async function cannotContinue(t: ActiveTask) {
  const recoveryMode = t.custodyHeld ? (confirm('Solicitar resgate por outro entregador? Cancele para devolver à loja.') ? 'RESCUE' : 'STORE_RETURN') : undefined
  await run(t.jobId, () => api(`/driver/delivery-jobs/${t.jobId}/cannot-continue`, { method: 'POST', body: JSON.stringify({ ...(recoveryMode ? { recoveryMode } : {}), requestId: rid() }) }), 'Não foi possível interromper a rota.')
}
async function releaseJob(jobId: string) {
  await run(jobId, () => api(`/driver/delivery-jobs/${jobId}/release`, { method: 'POST', body: JSON.stringify({ requestId: rid() }) }), 'Não foi possível liberar.')
}
async function transferCustody(jobId: string) {
  const task = active.value.find((candidate) => candidate.jobId === jobId)
  const transferId = task?.rescue?.transferId
  const code = transferId ? rescueCodes.value[transferId] ?? '' : ''
  if (!transferId || !/^\d{6}$/.test(code)) return
  await run(jobId, async () => api(`/driver/rescue-transfers/${transferId}/complete`, {
    method: 'POST',
    body: JSON.stringify({
      method: 'CODE',
      code,
      location: await foregroundLocation(),
      requestId: rid(),
    }),
  }), 'Não foi possível transferir a custódia.')
}
async function sourceUnavailable(jobId: string) {
  const transferId = active.value.find((candidate) => candidate.jobId === jobId)?.rescue?.transferId
  if (!transferId) return
  await run(jobId, () => api(`/driver/rescue-transfers/${transferId}/source-unavailable`, {
    method: 'POST',
    body: JSON.stringify({ requestId: rid() }),
  }), 'Não foi possível registrar origem indisponível.')
}
async function arriveRescueSource(jobId: string) {
  await run(jobId, async () => api(`/driver/delivery-jobs/${jobId}/arrive-source`, {
    method: 'POST',
    body: JSON.stringify({ location: await foregroundLocation(), requestId: rid() }),
  }), 'Não foi possível confirmar a chegada à origem.')
}
async function loadRescueProof(transferId: string) {
  await run(transferId, async () => {
    rescueProofs.value[transferId] = await api<RescueProof>(
      `/driver/rescue-transfers/${transferId}/proof`,
      { method: 'POST', body: JSON.stringify({ requestId: rid() }) },
    )
  }, 'Não foi possível gerar o comprovante de transferência.')
}

// --- Address change + returns ---
async function decideAddressChange(t: ActiveTask, accept: boolean) {
  if (!t.addressChange) return
  await run(t.taskId, () => api(`/driver/address-changes/${t.addressChange!.id}/${accept ? 'accept' : 'refuse'}`, { method: 'POST' }), 'Não foi possível responder à nova rota.')
}
async function declareReturn(r: ReturnCard) {
  await run(r.obligationId, () => api(`/driver/return-obligations/${r.obligationId}/declare`, { method: 'POST' }), 'Não foi possível declarar a devolução.')
}

const waze = (lat: number, lng: number) => `https://waze.com/ul?ll=${lat},${lng}&navigate=yes`
const wa = (phone: string | null) => (phone ? `https://wa.me/55${phone}` : null)

function paymentLine(t: ActiveTask) {
  if (isPaidOnline(t.paymentMethod)) return `Pago online - não cobrar (total ${formatBRL(t.totalCents)})`
  const how = t.paymentMethod === 'CASH'
    ? `dinheiro${t.changeForCents ? `, troco p/ ${formatBRL(t.changeForCents)}` : ''}`
    : 'maquininha'
  return `Receber: ${formatBRL(t.totalCents)} (${how})`
}

type JobGroup = {
  jobId: string
  jobStatus: string
  pickupSource: 'STORE' | 'DRIVER'
  storeName: string
  storeAddressText: string
  storeLat: number
  storeLng: number
  storePhone: string
  rescue: ActiveTask['rescue']
  tasks: ActiveTask[]
}
const toCollect = computed<JobGroup[]>(() => {
  const grouped = new Map<string, JobGroup>()
  for (const t of active.value) {
    if (t.status !== 'READY' && !(t.pickupSource === 'DRIVER' && t.rescue)) continue
    const g = grouped.get(t.jobId) ?? {
      jobId: t.jobId,
      jobStatus: t.jobStatus,
      pickupSource: t.pickupSource,
      storeName: t.storeName,
      storeAddressText: t.storeAddressText,
      storeLat: t.storeLat,
      storeLng: t.storeLng,
      storePhone: t.storePhone,
      rescue: t.rescue,
      tasks: [],
    }
    g.tasks.push(t)
    grouped.set(t.jobId, g)
  }
  return [...grouped.values()]
})
const toDeliver = computed(() =>
  active.value.filter((t) => t.status === 'ACTIVE' && t.rescue === null))
</script>

<template>
  <main class="mx-auto max-w-lg space-y-4 p-4">
    <p v-if="error" class="text-sm text-red-600">{{ error }}</p>

    <section v-if="rescueSources.length" class="rounded border border-orange-400 bg-orange-50 p-3">
      <h2 class="font-bold">Transferir carga para outro entregador</h2>
      <p class="text-xs text-orange-800">Mantenha a carga com você até o código ser confirmado.</p>
      <ul class="mt-2 space-y-2">
        <li v-for="source in rescueSources" :key="source.transferId" class="rounded border border-orange-300 bg-white p-3">
          <p class="font-semibold">{{ source.storeName }} · {{ source.taskCount }} entrega(s)</p>
          <button
            v-if="!rescueProofs[source.transferId]"
            class="mt-2 rounded bg-black px-2 py-1 text-sm text-white"
            :disabled="busy === source.transferId"
            @click="loadRescueProof(source.transferId)"
          >Gerar código de transferência</button>
          <div v-else class="mt-2 space-y-1">
            <p class="text-xs">Passe este código ao entregador que chegou:</p>
            <strong class="block font-mono text-3xl tracking-[.3em]">{{ rescueProofs[source.transferId]!.code }}</strong>
            <p class="text-xs text-gray-500">Expira em {{ new Date(rescueProofs[source.transferId]!.qrExpiresAt).toLocaleString('pt-BR') }}.</p>
          </div>
        </li>
      </ul>
    </section>

    <section v-if="returns.length" class="rounded border border-yellow-500 bg-yellow-50 p-3">
      <h2 class="font-bold">📦 Devolver na loja ({{ returns.length }})</h2>
      <p class="text-xs text-yellow-800">O pagamento é liberado após a loja confirmar o recebimento.</p>
      <ul class="mt-2 space-y-2">
        <li v-for="r in returns" :key="r.obligationId" class="rounded border border-yellow-300 bg-white p-3">
          <p class="font-semibold">{{ r.storeName }}</p>
          <p class="text-xs text-gray-500">{{ r.storeAddressText }}</p>
          <p v-if="r.driverReturnedAt" class="mt-2 rounded bg-blue-50 p-2 text-xs text-blue-800">✓ Devolução informada — aguardando a loja confirmar.</p>
          <button v-else class="mt-2 rounded bg-black px-2 py-1 text-sm text-white disabled:opacity-50" :disabled="busy === r.obligationId" @click="declareReturn(r)">Devolvi na loja</button>
        </li>
      </ul>
    </section>

    <section>
      <h2 class="font-bold">Coletar ({{ toCollect.length }})</h2>
      <ul class="mt-2 space-y-2">
        <li v-for="g in toCollect" :key="g.jobId" class="rounded border p-3" :class="g.pickupSource === 'DRIVER' ? 'border-orange-400 bg-orange-50' : ''">
          <p class="font-semibold">{{ g.storeName }}<span v-if="g.pickupSource === 'DRIVER'" class="ml-1 text-xs font-semibold text-orange-700">🔁 resgate</span></p>
          <p class="text-xs text-gray-500">
            {{ g.pickupSource === 'DRIVER' ? 'Coleta com outro entregador' : `Coleta: ${g.storeAddressText}` }}
            · {{ g.tasks.length }} entrega(s)
          </p>
          <ul class="mt-1 space-y-1">
            <li v-for="t in g.tasks" :key="t.taskId" class="text-xs text-gray-600">
              → {{ t.destAddressText ?? 'Retirada' }}
              <span v-if="t.addressChange" class="ml-1 rounded bg-blue-50 px-1 text-blue-700">nova rota proposta</span>
              <span v-if="t.addressChange" class="ml-1 inline-flex gap-1">
                <button class="rounded bg-black px-1 text-white" :disabled="busy === t.taskId" @click="decideAddressChange(t, true)">aceitar</button>
                <button class="rounded border px-1" :disabled="busy === t.taskId" @click="decideAddressChange(t, false)">recusar</button>
              </span>
            </li>
          </ul>
          <div class="mt-2 flex flex-wrap gap-2 text-sm">
            <template v-if="g.pickupSource === 'DRIVER'">
              <a
                v-if="g.rescue"
                :href="waze(g.rescue.pickupPoint.lat, g.rescue.pickupPoint.lng)"
                target="_blank"
                class="rounded border px-2 py-1 underline"
              >Waze origem</a>
              <button
                v-if="g.rescue?.status === 'ASSIGNED'"
                class="rounded bg-black px-2 py-1 text-white"
                :disabled="busy === g.jobId"
                @click="arriveRescueSource(g.jobId)"
              >Cheguei à origem</button>
              <template v-else-if="g.rescue?.status === 'ARRIVED'">
                <input
                  v-model="rescueCodes[g.rescue.transferId]"
                  aria-label="Código de transferência do resgate"
                  inputmode="numeric"
                  maxlength="6"
                  pattern="[0-9]{6}"
                  class="min-w-0 flex-1 rounded border p-2"
                  placeholder="Código de 6 dígitos"
                />
                <button
                  class="rounded bg-black px-2 py-1 text-white disabled:opacity-40"
                  :disabled="busy === g.jobId || !/^[0-9]{6}$/.test(rescueCodes[g.rescue.transferId] ?? '')"
                  @click="transferCustody(g.jobId)"
                >Receber carga</button>
                <button
                  class="rounded border px-2 py-1"
                  :disabled="busy === g.jobId"
                  @click="scanning = { kind: 'RESCUE', transferId: g.rescue.transferId }"
                >Ler QR</button>
                <button
                  class="rounded border border-red-500 px-2 py-1 text-red-600"
                  :disabled="busy === g.jobId || (g.rescue.sourceUnavailableAfter !== null && now < new Date(g.rescue.sourceUnavailableAfter).getTime())"
                  @click="sourceUnavailable(g.jobId)"
                >Origem indisponível</button>
              </template>
            </template>
            <template v-else>
              <a :href="waze(g.storeLat, g.storeLng)" target="_blank" class="rounded border px-2 py-1 underline">Waze loja</a>
              <a :href="`https://wa.me/55${g.storePhone}`" target="_blank" class="rounded border px-2 py-1 underline">WhatsApp loja</a>
              <button
                v-if="g.jobStatus === 'ASSIGNED'"
                class="rounded bg-black px-2 py-1 text-white"
                :disabled="busy === g.jobId"
                @click="arriveStore(g.jobId)"
              >Cheguei à loja</button>
              <button v-else-if="!pickupProofs[g.jobId]" class="rounded border px-2 py-1" :disabled="busy === g.jobId" @click="loadPickupProof(g.jobId)">Ver confirmação de coleta</button>
              <template v-else-if="pickupProofs[g.jobId]">
                <strong class="rounded bg-gray-50 px-2 py-1 font-mono text-lg tracking-widest">PIN {{ pickupProofs[g.jobId]!.pin }}</strong>
                <button v-if="pickupProofs[g.jobId]!.mode === 'NONE'" class="rounded bg-black px-2 py-1 text-white" :disabled="busy === g.jobId" @click="collect(g.jobId)">Coletei</button>
                <span v-else-if="pickupProofs[g.jobId]!.mode === 'CLICK'" class="rounded bg-blue-50 px-2 py-1 text-xs">Informe o PIN à loja e aguarde a confirmação.</span>
                <button v-else class="rounded bg-black px-2 py-1 text-white" @click="scanning = { kind: 'STORE', jobId: g.jobId }">Ler QR da loja</button>
              </template>
            </template>
            <button v-if="g.pickupSource === 'STORE'" class="rounded border border-red-400 px-2 py-1 text-red-600" :disabled="busy === g.jobId" @click="releaseJob(g.jobId)">Liberar</button>
            <button :data-testid="`unsafe-before-pickup-${g.tasks[0]!.taskId}`" class="rounded border border-red-600 px-2 py-1 text-red-700" :disabled="busy === g.tasks[0]!.taskId" @click="reportProblem(g.tasks[0]!, 'UNSAFE_DELIVERY')">Local inseguro</button>
            <button class="rounded border border-orange-500 px-2 py-1 text-orange-700" :disabled="busy === g.jobId" @click="cannotContinue(g.tasks[0]!)">Não posso continuar</button>
          </div>
        </li>
      </ul>
      <p v-if="toCollect.length === 0" class="mt-1 text-sm text-gray-500">Nada pra coletar.</p>
    </section>

    <section>
      <h2 class="font-bold">Entregar ({{ toDeliver.length }})</h2>
      <ul class="mt-2 space-y-2">
        <li v-for="t in toDeliver" :key="t.taskId" class="rounded border border-green-500 p-3">
          <p class="font-semibold">{{ t.customerName }}<span v-if="t.pickupSource === 'DRIVER'" class="ml-1 text-xs font-semibold text-orange-700">🔁 resgate</span></p>
          <RouterLink :to="`/entregas/${t.orderId}/conversas`" class="text-sm underline">Conversas</RouterLink>
          <p class="text-xs text-gray-500">Entrega: {{ t.destAddressText }}<template v-if="t.destAddressReference"> · {{ t.destAddressReference }}</template></p>
          <p class="text-xs" :class="isPaidOnline(t.paymentMethod) ? 'font-semibold text-green-700' : ''">{{ paymentLine(t) }}</p>
          <p v-if="t.note" class="text-xs italic">Obs: {{ t.note }}</p>
          <div v-if="t.incident" class="mt-2 rounded border border-purple-300 bg-purple-50 p-2 text-xs">
            <strong>{{ t.incident.type }}</strong> · {{ t.incident.family }}
            <span v-if="t.incident.currentDeadlineAt" class="block">Prazo: {{ new Date(t.incident.currentDeadlineAt).toLocaleString('pt-BR') }}</span>
            <div v-if="t.incident.isOriginDriver" class="mt-1 flex gap-2">
              <button class="rounded bg-black px-2 py-1 text-white" :disabled="busy === t.taskId" @click="resumeIncident(t)">Cliente apareceu</button>
              <button class="rounded border border-red-400 px-2 py-1 text-red-600" :disabled="busy === t.taskId" @click="failIncident(t)">Encerrar (devolver)</button>
            </div>
          </div>
          <div v-if="t.addressChange" class="mt-2 rounded border border-blue-300 bg-blue-50 p-2 text-xs">
            <strong>Nova rota proposta</strong>
            <div class="mt-1 flex gap-2">
              <button class="rounded bg-black px-2 py-1 text-white" :disabled="busy === t.taskId" @click="decideAddressChange(t, true)">Aceitar</button>
              <button class="rounded border px-2 py-1" :disabled="busy === t.taskId" @click="decideAddressChange(t, false)">Recusar</button>
            </div>
          </div>
          <div class="mt-2 flex flex-wrap gap-2 text-sm">
            <a v-if="t.destLat && t.destLng" :href="waze(t.destLat, t.destLng)" target="_blank" class="rounded border px-2 py-1 underline">Waze cliente</a>
            <a v-if="wa(t.customerPhone)" :href="wa(t.customerPhone)!" target="_blank" class="rounded border px-2 py-1 underline">WhatsApp cliente</a>
            <button
              v-if="!t.arrivedDestination"
              class="rounded bg-black px-2 py-1 text-white"
              :disabled="busy === t.taskId"
              @click="arriveDestination(t)"
            >Cheguei ao cliente</button>
            <template v-else>
              <input v-model="deliveryCodes[t.taskId]" inputmode="numeric" maxlength="6" pattern="[0-9]{6}" aria-label="Código de recebimento do cliente" placeholder="Código de 6 dígitos" class="min-w-0 flex-1 rounded border p-2" />
              <button :disabled="!/^[0-9]{6}$/.test(deliveryCodes[t.taskId] ?? '') || busy === t.taskId" class="rounded bg-green-600 px-2 py-1 text-white disabled:opacity-40" @click="deliver(t)">Finalizar entrega</button>
            </template>
            <select v-if="t.arrivedDestination" aria-label="Registrar problema na entrega" class="rounded border p-1" :disabled="busy === t.taskId" @change="reportProblem(t, ($event.target as HTMLSelectElement).value); ($event.target as HTMLSelectElement).value = ''">
              <option value="">Problema…</option>
              <option value="CUSTOMER_UNAVAILABLE">Cliente ausente</option>
              <option value="WRONG_ADDRESS">Endereço incorreto</option>
              <option value="REFUSED_PAYMENT">Pagamento recusado</option>
              <option value="UNSAFE_DELIVERY">Local inseguro</option>
            </select>
            <select v-model="damageCategories[t.taskId]" aria-label="Categoria da avaria" class="rounded border border-red-500 p-1 text-red-700" :disabled="busy === t.taskId || damageDrafts.has(t.taskId)">
              <option value="">Carga avariada…</option>
              <option value="SPILLED">Derramada</option>
              <option value="CRUSHED">Amassada</option>
              <option value="TEMPERATURE">Temperatura</option>
              <option value="PACKAGING">Embalagem</option>
              <option value="CONTAMINATION">Contaminação</option>
              <option value="MISSING_PARTS">Itens faltando</option>
              <option value="OTHER_DAMAGE">Outro</option>
            </select>
            <template v-if="damageCategories[t.taskId]">
              <input
                v-model="damageNotes[t.taskId]"
                aria-label="Descrição da avaria"
                class="min-w-0 rounded border p-1"
                maxlength="1000"
                placeholder="Descrição opcional"
                :disabled="busy === t.taskId || damageDrafts.has(t.taskId)"
              />
              <input
                aria-label="Fotos da avaria"
                class="max-w-full text-xs"
                type="file"
                accept="image/jpeg,image/png,image/webp"
                multiple
                :disabled="busy === t.taskId || damageDrafts.has(t.taskId)"
                @change="selectDamageEvidence(t.taskId, $event)"
              />
              <button
                :data-testid="`submit-damage-${t.taskId}`"
                class="rounded bg-red-700 px-2 py-1 text-white disabled:opacity-40"
                :disabled="busy === t.taskId || !(damageFiles[t.taskId]?.length)"
                @click="reportDamage(t)"
              >Enviar avaria</button>
            </template>
            <button class="rounded border border-orange-500 px-2 py-1 text-orange-700" :disabled="busy === t.jobId" @click="cannotContinue(t)">Não posso continuar</button>
          </div>
        </li>
      </ul>
      <p v-if="toDeliver.length === 0" class="mt-1 text-sm text-gray-500">Nada em rota.</p>
    </section>

    <button
      v-if="nextCursor"
      type="button"
      data-testid="load-more-driver-operations"
      class="w-full rounded border px-3 py-2 text-sm"
      :disabled="loadingMore"
      @click="loadMore"
    >
      {{ loadingMore ? 'Carregando…' : 'Carregar mais operações' }}
    </button>

    <div v-if="scanning" class="fixed inset-0 z-20 flex items-center justify-center bg-black/60 p-4">
      <div class="w-full max-w-md rounded bg-white p-3">
        <PickupQrScanner @decoded="consumeQr" @cancel="scanning = null" @error="error = 'Câmera indisponível. Use o código de seis dígitos.'" />
      </div>
    </div>
  </main>
</template>
