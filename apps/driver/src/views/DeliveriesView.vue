<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  createAdaptiveRefresh,
  operationalPollingEnabled,
  operationalPollingIntervalMs,
  type AdaptiveRefreshController,
  type RefreshRunContext,
} from '@delivery/shared'
import {
  DELIVERY_FAIL_REASONS,
  DELIVERY_FAIL_REASON_LABELS,
  formatBRL,
  isPaidOnline,
  ORDER_STATUS_LABELS,
  type DeliveryFailReason,
  type OrderStatus,
  type PaymentMethod,
} from '@delivery/shared/constants'
import { api, apiBlob } from '../lib/api'
import { pushHealth, subscribePushHealth } from '../lib/push'
import PickupQrScanner from '../components/PickupQrScanner.vue'

type ReturnEvidenceDescriptor = {
  id: string
  contentType: 'image/jpeg' | 'image/png' | 'image/webp'
  createdAt: string
}

type Delivery = {
  id: string
  status: OrderStatus
  paymentMethod: PaymentMethod
  changeForCents: number | null
  totalCents: number
  deliveryFeeCents: number | null
  addressText: string | null
  addressReference: string | null
  addressLat: number | null
  addressLng: number | null
  storeName: string
  storeAddressText: string
  storeLat: number
  storeLng: number
  storePhone: string
  customerName: string
  customerPhone: string | null
  note: string | null
  createdAt: string
  batchId: string | null
  activeRecoveryRunId: string | null
  driverArrivedAt: string | null
  returnPendingAt: string | null
  returnedAt: string | null
  driverReturnedAt: string | null
  returnEvidence?: ReturnEvidenceDescriptor[]
  returnPhotoCount?: number
  conversationUnreadCount: number
  incident: { id: string; type: string; state: string; outcome: string | null; currentDeadlineAt: string | null; isOriginDriver: boolean } | null
  routeChangeProposal: { id: string; status: string; responseDeadlineAt: string | null; proposedDriverPayCents: number | null } | null
}
type PickupProof = { mode: 'CLICK' | 'QR' | 'NONE'; pin: string; requiresQrScan: boolean }
type CorrectionRun = {
  resourceKind: 'CORRECTION_RUN'
  runId: string
  status: 'ASSIGNED' | 'ARRIVED_STORE' | 'PICKED_UP' | 'ARRIVED_CUSTOMER'
  payCents: number
  pickupConfirmationMode: 'CLICK' | 'QR' | 'NONE'
  storeName: string
  storeAddressText: string
  destinationAddressText: string | null
  destinationAddressReference: string | null
}

const active = ref<Delivery[]>([])
const correctionRuns = ref<CorrectionRun[]>([])
const doneList = ref<Delivery[]>([])
const returnList = ref<Delivery[]>([])
const error = ref('')
const failFor = ref<Delivery | null>(null)
const failReason = ref<DeliveryFailReason>('NO_ANSWER')
const failNote = ref('')
const uploadingReturnFor = ref<string | null>(null)
const pickupProofs = ref<Record<string, PickupProof>>({})
const deliveryCodes = ref<Record<string, string>>({})
const scanningFor = ref<string | null>(null)
const handoffBusy = ref<string | null>(null)
const incidentBusy = ref<string | null>(null)
const historyOpen = ref(false)
const historyLoaded = ref(false)
let historyStale = true
let coordinator: AdaptiveRefreshController | undefined
let disposeHealth: (() => void) | undefined
const pollingEnabled = operationalPollingEnabled(import.meta.env.VITE_DISABLE_POLLING)
const pollingIntervalMs = operationalPollingIntervalMs(
  import.meta.env.VITE_OPERATIONAL_POLL_INTERVAL_MS,
)
function refresh(): Promise<void> {
  return coordinator?.refresh() ?? Promise.resolve()
}
const evidenceUrls = ref<Record<string, string>>({})
let evidenceGeneration = 0

async function syncEvidence(rows: Delivery[]) {
  const generation = ++evidenceGeneration
  const descriptors = rows.flatMap((row) => row.returnEvidence ?? [])
  const wanted = new Set(descriptors.map((descriptor) => descriptor.id))
  const next = { ...evidenceUrls.value }
  for (const [id, url] of Object.entries(next)) {
    if (!wanted.has(id)) {
      URL.revokeObjectURL(url)
      delete next[id]
    }
  }
  await Promise.all(descriptors.map(async (descriptor) => {
    if (next[descriptor.id]) return
    try {
      const blob = await apiBlob(`/return-evidence/${descriptor.id}`)
      const url = URL.createObjectURL(blob)
      if (generation !== evidenceGeneration) URL.revokeObjectURL(url)
      else next[descriptor.id] = url
    } catch {
      // Evidence may expire or be denied while the list is refreshing.
    }
  }))
  if (generation === evidenceGeneration) evidenceUrls.value = next
}

function revokeEvidenceUrls() {
  evidenceGeneration++
  for (const url of Object.values(evidenceUrls.value)) URL.revokeObjectURL(url)
  evidenceUrls.value = {}
}

async function load(ctx: RefreshRunContext): Promise<void> {
  try {
    // One hot snapshot: active deliveries plus pending returns. Completed history
    // remains cold and is loaded lazily when its disclosure opens.
    const snapshot = await api<{ active: Delivery[]; returns: Delivery[]; correctionRuns: CorrectionRun[] }>('/driver/deliveries/operations')
    if (ctx.isStale()) return
    active.value = snapshot.active
    correctionRuns.value = snapshot.correctionRuns ?? []
    returnList.value = snapshot.returns
    await syncEvidence(snapshot.returns)
    historyStale = true
    if (historyOpen.value) await loadHistory(ctx)
  } catch (e) {
    if (!ctx.isStale()) error.value = e instanceof Error ? e.message : 'Erro'
  }
}

/** Cold completed history: loaded on first disclosure and refreshed only while open. */
async function loadHistory(ctx?: RefreshRunContext): Promise<void> {
  try {
    const rows = await api<Delivery[]>('/driver/deliveries?scope=done')
    if (ctx?.isStale()) return
    doneList.value = rows
    historyLoaded.value = true
    historyStale = false
  } catch (e) {
    if (!ctx?.isStale()) error.value = e instanceof Error ? e.message : 'Erro'
  }
}

function onHistoryToggle(event: Event) {
  historyOpen.value = (event.target as HTMLDetailsElement).open
  if (historyOpen.value && (!historyLoaded.value || historyStale)) void loadHistory()
}

function onPush(event: Event) {
  const detail = (event as CustomEvent<{ topic?: string }>).detail
  if (detail?.topic === 'driver-deliveries' || detail?.topic === 'order-conversations') void refresh()
}

onMounted(() => {
  coordinator = createAdaptiveRefresh({
    load,
    intervalMs: pollingIntervalMs,
    pollingEnabled,
    pushHealth,
  })
  void coordinator.start()
  disposeHealth = subscribePushHealth(() => coordinator?.syncHealth())
  window.addEventListener('delivery:push', onPush)
})
onBeforeUnmount(() => {
  coordinator?.dispose()
  disposeHealth?.()
  window.removeEventListener('delivery:push', onPush)
  revokeEvidenceUrls()
})

async function act(o: Delivery, action: 'collect' | 'release') {
  error.value = ''
  try {
    await api(`/driver/orders/${o.id}/${action}`, { method: 'POST' })
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
  }
}

async function loadPickupProof(kind: 'orders' | 'batches', id: string) {
  handoffBusy.value = id; error.value = ''
  try { pickupProofs.value[id] = await api<PickupProof>(`/driver/${kind}/${id}/pickup-proof`) }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível carregar a confirmação.' }
  finally { handoffBusy.value = null }
}

async function consumeQr(token: string) {
  const resource = scanningFor.value
  scanningFor.value = null
  if (!resource) return
  handoffBusy.value = resource; error.value = ''
  try { await api('/driver/pickup-qr/consume', { method: 'POST', body: JSON.stringify({ token }) }); delete pickupProofs.value[resource]; await refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'QR inválido ou expirado. Tente novamente.' }
  finally { handoffBusy.value = null }
}

async function correctionLocationAction(
  run: CorrectionRun,
  action: 'arrived-store' | 'arrived-customer',
) {
  handoffBusy.value = run.runId
  error.value = ''
  try {
    await api(`/driver/correction-runs/${run.runId}/${action}`, {
      method: 'POST',
      body: JSON.stringify({
        location: await foregroundLocation(),
        requestId: crypto.randomUUID(),
      }),
    })
    await refresh()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Não foi possível confirmar a chegada.'
  } finally {
    handoffBusy.value = null
  }
}

async function loadCorrectionPickupProof(run: CorrectionRun) {
  handoffBusy.value = run.runId
  error.value = ''
  try {
    pickupProofs.value[run.runId] = await api<PickupProof>(
      `/driver/correction-runs/${run.runId}/pickup-proof`,
    )
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Não foi possível carregar a confirmação.'
  } finally {
    handoffBusy.value = null
  }
}

async function collectCorrection(run: CorrectionRun) {
  handoffBusy.value = run.runId
  error.value = ''
  try {
    await api(`/driver/correction-runs/${run.runId}/collect`, { method: 'POST' })
    delete pickupProofs.value[run.runId]
    await refresh()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Não foi possível confirmar a coleta.'
  } finally {
    handoffBusy.value = null
  }
}

async function releaseCorrection(run: CorrectionRun) {
  handoffBusy.value = run.runId
  error.value = ''
  try {
    await api(`/driver/correction-runs/${run.runId}/release`, {
      method: 'POST',
      body: JSON.stringify({ requestId: crypto.randomUUID() }),
    })
    delete pickupProofs.value[run.runId]
    await refresh()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Não foi possível liberar a reentrega.'
  } finally {
    handoffBusy.value = null
  }
}

async function completeCorrection(run: CorrectionRun) {
  const code = deliveryCodes.value[run.runId] ?? ''
  if (!/^\d{6}$/.test(code) || handoffBusy.value) return
  handoffBusy.value = run.runId
  error.value = ''
  try {
    await api(`/driver/correction-runs/${run.runId}/complete`, {
      method: 'POST',
      body: JSON.stringify({ code, requestId: crypto.randomUUID() }),
    })
    delete deliveryCodes.value[run.runId]
    await refresh()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Código inválido ou confirmação indisponível.'
  } finally {
    handoffBusy.value = null
  }
}

async function deliver(o: Delivery) {
  const code = deliveryCodes.value[o.id] ?? ''
  if (!/^\d{6}$/.test(code) || handoffBusy.value) return
  handoffBusy.value = o.id; error.value = ''
  try { await api(`/driver/orders/${o.id}/deliver`, { method: 'POST', body: JSON.stringify({ code }) }); delete deliveryCodes.value[o.id]; await refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Código inválido ou confirmação indisponível.' }
  finally { handoffBusy.value = null }
}

async function arrive(o: Delivery) {
  error.value = ''
  let location: Awaited<ReturnType<typeof foregroundLocation>>
  try {
    location = await foregroundLocation()
  } catch {
    error.value = 'Não foi possível obter sua localização. Permita o GPS para confirmar chegada.'
    return
  }
  try {
    await api(`/driver/orders/${o.id}/arrived`, {
      method: 'POST',
      body: JSON.stringify({ location, requestId: crypto.randomUUID() }),
    })
    await refresh()
  } catch (e) { error.value = e instanceof Error ? e.message : 'Erro' }
}

async function foregroundLocation() {
  const position = await new Promise<GeolocationPosition>((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 10_000 }))
  return { lat: position.coords.latitude, lng: position.coords.longitude, accuracyM: position.coords.accuracy, sampleTimestamp: new Date(position.timestamp).toISOString() }
}

async function arriveCustomerForIncident(o: Delivery) {
  incidentBusy.value = o.id
  try { await api(`/driver/orders/${o.id}/arrive-customer`, { method: 'POST', body: JSON.stringify({ location: await foregroundLocation(), requestId: crypto.randomUUID() }) }); await refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível confirmar chegada.' }
  finally { incidentBusy.value = null }
}

async function openAttemptIncident(o: Delivery, reason: 'CUSTOMER_UNAVAILABLE' | 'WRONG_ADDRESS' | 'REFUSED_PAYMENT' | 'UNSAFE_DELIVERY') {
  const privateNote = reason === 'UNSAFE_DELIVERY' ? prompt('Relato privado de segurança:')?.trim() : undefined
  if (reason === 'UNSAFE_DELIVERY' && !privateNote) return
  incidentBusy.value = o.id
  try { await api(`/driver/orders/${o.id}/incidents/delivery-attempt`, { method: 'POST', body: JSON.stringify({ reason, ...(privateNote ? { note: privateNote } : {}), requestId: crypto.randomUUID() }) }); await refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível registrar o incidente.' }
  finally { incidentBusy.value = null }
}

async function cannotContinueDelivery(o: Delivery) {
  const recoveryMode = o.status === 'OUT_FOR_DELIVERY' ? (confirm('Solicitar resgate por outro entregador? Cancele para devolver à loja.') ? 'RESCUE' : 'STORE_RETURN') : undefined
  incidentBusy.value = o.id
  try { await api(`/driver/orders/${o.id}/incidents/cannot-continue`, { method: 'POST', body: JSON.stringify({ recoveryMode, ...(recoveryMode === 'RESCUE' ? { location: await foregroundLocation() } : {}), requestId: crypto.randomUUID() }) }); await refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível interromper a rota.' }
  finally { incidentBusy.value = null }
}

async function reportDamage(o: Delivery, event: Event) {
  const input = event.target as HTMLInputElement; const file = input.files?.[0]; input.value = ''
  if (!file) return
  const category = prompt('Categoria: SPILLED, CRUSHED, TEMPERATURE, PACKAGING, CONTAMINATION, MISSING_PARTS ou OTHER_DAMAGE') ?? ''
  if (!['SPILLED', 'CRUSHED', 'TEMPERATURE', 'PACKAGING', 'CONTAMINATION', 'MISSING_PARTS', 'OTHER_DAMAGE'].includes(category)) { error.value = 'Categoria inválida'; return }
  incidentBusy.value = o.id
  try { await api(`/driver/orders/${o.id}/incidents/damage?category=${encodeURIComponent(category)}&requestId=${crypto.randomUUID()}`, { method: 'POST', headers: { 'Content-Type': file.type }, body: file }); await refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível registrar a avaria.' }
  finally { incidentBusy.value = null }
}

async function uploadIncidentEvidence(o: Delivery, event: Event) {
  const input = event.target as HTMLInputElement; const file = input.files?.[0]; input.value = ''
  if (!file || !o.incident) return
  incidentBusy.value = o.id
  try { await api(`/driver/orders/${o.id}/incidents/${o.incident.id}/evidence`, { method: 'POST', headers: { 'Content-Type': file.type }, body: file }); await refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível anexar a evidência.' }
  finally { incidentBusy.value = null }
}

async function decideRouteChange(o: Delivery, accept: boolean) {
  if (!o.routeChangeProposal) return
  incidentBusy.value = o.id
  try {
    await api(`/driver/route-changes/${o.routeChangeProposal.id}/${accept ? 'accept' : 'refuse'}`, {
      method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID() }),
    })
    await refresh()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível responder à nova rota.' }
  finally { incidentBusy.value = null }
}

async function showRescueProof(o: Delivery) {
  if (!o.activeRecoveryRunId || incidentBusy.value) return
  incidentBusy.value = o.id
  try {
    const proof = await api<{ code: string; expiresAt: string }>(`/driver/rescue-runs/${o.activeRecoveryRunId}/transfer-proof`, {
      method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID() }),
    })
    alert(`Código de transferência: ${proof.code}\nVálido até ${new Date(proof.expiresAt).toLocaleTimeString('pt-BR')}`)
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível gerar o código de transferência.' }
  finally { incidentBusy.value = null }
}

async function actBatch(batchId: string, action: 'collect' | 'release') {
  error.value = ''
  try {
    await api(`/driver/batches/${batchId}/${action}`, { method: 'POST' })
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
  }
}

async function submitFail() {
  if (!failFor.value) return
  try {
    await api(`/driver/orders/${failFor.value.id}/fail`, {
      method: 'POST',
      body: JSON.stringify({ reason: failReason.value, note: failNote.value || undefined }),
    })
    failFor.value = null
    failNote.value = ''
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
  }
}

async function markReturned(o: Delivery) {
  error.value = ''
  try {
    await api(`/driver/orders/${o.id}/returned`, { method: 'POST' })
    await refresh()
  } catch (e) { error.value = e instanceof Error ? e.message : 'Erro' }
}

async function uploadReturnPhoto(o: Delivery, event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  error.value = ''
  uploadingReturnFor.value = o.id
  try {
    await api(`/driver/orders/${o.id}/return-photo`, {
      method: 'PUT',
      headers: { 'Content-Type': file.type },
      body: file,
    })
    await refresh()
  } catch (e) { error.value = e instanceof Error ? e.message : 'Erro' }
  finally { uploadingReturnFor.value = null }
}

const waze = (lat: number, lng: number) => `https://waze.com/ul?ll=${lat},${lng}&navigate=yes`
const wa = (phone: string | null) => (phone ? `https://wa.me/55${phone}` : null)
const collectible = (o: Delivery) => o.status === 'READY' || o.status === 'AWAITING_DRIVER'
const inRoute = (o: Delivery) => o.status === 'OUT_FOR_DELIVERY'
const waiting = (o: Delivery) => !collectible(o) && !inRoute(o)

function paymentLine(o: Delivery) {
  if (isPaidOnline(o.paymentMethod)) return `Pago online - não cobrar (total ${formatBRL(o.totalCents)})`
  const how = o.paymentMethod === 'CASH'
    ? `dinheiro${o.changeForCents ? `, troco p/ ${formatBRL(o.changeForCents)}` : ''}`
    : 'maquininha'
  return `Receber: ${formatBRL(o.totalCents)} (${how})`
}

const batchPickups = computed(() => {
  const grouped = new Map<string, Delivery[]>()
  for (const delivery of active.value) {
    if (!inRoute(delivery) && delivery.batchId) {
      const group = grouped.get(delivery.batchId) ?? []
      group.push(delivery)
      grouped.set(delivery.batchId, group)
    }
  }
  return [...grouped.entries()].map(([batchId, deliveries]) => ({
    batchId,
    deliveries,
    storeName: deliveries[0]!.storeName,
    storeAddressText: deliveries[0]!.storeAddressText,
    ready: deliveries.every((delivery) => delivery.status === 'READY'),
  }))
})
const toCollect = computed(() => active.value.filter((o) => !inRoute(o) && !o.batchId))
const toDeliver = computed(() => active.value.filter(inRoute))
const pendingReturns = computed(() => returnList.value)
const history = computed(() => doneList.value.filter((o) => !pendingReturns.value.some((pending) => pending.id === o.id)))
</script>

<template>
  <main class="mx-auto max-w-lg space-y-4 p-4">
    <p v-if="error" class="text-sm text-red-600">{{ error }}</p>

    <section v-if="correctionRuns.length" class="space-y-3 rounded border border-purple-400 bg-purple-50 p-3">
      <h2 class="font-bold">🔁 Reentregas ({{ correctionRuns.length }})</h2>
      <article v-for="run in correctionRuns" :key="run.runId" class="rounded border border-purple-300 bg-white p-3">
        <p class="font-semibold">{{ run.storeName }} · Reentrega</p>
        <p class="text-xs text-gray-600">Coleta: {{ run.storeAddressText }}</p>
        <p v-if="run.destinationAddressText" class="text-xs text-gray-600">
          Destino: {{ run.destinationAddressText }}<span v-if="run.destinationAddressReference"> — {{ run.destinationAddressReference }}</span>
        </p>
        <p class="mt-1 text-xs font-semibold text-purple-800">
          {{ run.status === 'ASSIGNED' ? 'Vá até a loja' : run.status === 'ARRIVED_STORE' ? 'Confirme a coleta' : run.status === 'PICKED_UP' ? 'Em rota para o cliente' : 'Confirme a entrega' }}
        </p>

        <div class="mt-2 flex flex-wrap gap-2">
          <button
            v-if="run.status === 'ASSIGNED'"
            class="rounded bg-black px-2 py-1 text-white"
            :disabled="handoffBusy === run.runId"
            @click="correctionLocationAction(run, 'arrived-store')"
          >Cheguei na loja</button>
          <button
            v-if="run.status === 'ASSIGNED' || run.status === 'ARRIVED_STORE'"
            class="rounded border px-2 py-1"
            :disabled="handoffBusy === run.runId"
            @click="releaseCorrection(run)"
          >Liberar reentrega</button>

          <template v-if="run.status === 'ARRIVED_STORE'">
            <button
              v-if="!pickupProofs[run.runId]"
              class="rounded border px-2 py-1"
              :disabled="handoffBusy === run.runId"
              @click="loadCorrectionPickupProof(run)"
            >Abrir confirmação de coleta</button>
            <template v-else>
              <p class="w-full text-sm">PIN para informar à loja: <strong class="font-mono text-xl tracking-widest">{{ pickupProofs[run.runId]!.pin }}</strong></p>
              <button
                v-if="pickupProofs[run.runId]!.mode === 'NONE'"
                class="rounded bg-black px-2 py-1 text-white"
                @click="collectCorrection(run)"
              >Coletei a reentrega</button>
              <p v-else-if="pickupProofs[run.runId]!.mode === 'CLICK'" class="text-xs text-gray-600">
                Aguarde a loja comparar o PIN e confirmar.
              </p>
              <button
                v-else
                class="rounded bg-black px-2 py-1 text-white"
                @click="scanningFor = run.runId"
              >Ler QR da loja</button>
            </template>
          </template>

          <button
            v-if="run.status === 'PICKED_UP'"
            class="rounded bg-black px-2 py-1 text-white"
            :disabled="handoffBusy === run.runId"
            @click="correctionLocationAction(run, 'arrived-customer')"
          >Cheguei no cliente</button>

          <div v-if="run.status === 'ARRIVED_CUSTOMER'" class="w-full space-y-2">
            <label class="block text-sm">
              Código de entrega do cliente
              <input
                v-model="deliveryCodes[run.runId]"
                inputmode="numeric"
                maxlength="6"
                class="mt-1 w-full rounded border p-2 font-mono tracking-widest"
              />
            </label>
            <button
              class="w-full rounded bg-black p-2 text-white"
              :disabled="!/^\d{6}$/.test(deliveryCodes[run.runId] ?? '') || handoffBusy === run.runId"
              @click="completeCorrection(run)"
            >Confirmar entrega</button>
          </div>
        </div>
      </article>
    </section>

    <section v-if="pendingReturns.length" class="rounded border border-yellow-500 bg-yellow-50 p-3">
      <h2 class="font-bold">📦 Devolver na loja ({{ pendingReturns.length }})</h2>
      <p class="text-xs text-yellow-800">O pagamento é liberado após a loja confirmar o recebimento.</p>
      <ul class="mt-2 space-y-2">
        <li v-for="o in pendingReturns" :key="o.id" class="rounded border border-yellow-300 bg-white p-3">
          <p class="font-semibold">{{ o.storeName }}</p>
          <RouterLink :to="`/entregas/${o.id}/conversas`" class="text-sm underline">Conversas<span v-if="o.conversationUnreadCount"> ({{ o.conversationUnreadCount }} não lidas)</span></RouterLink>
          <p class="text-xs text-gray-500">{{ o.storeAddressText }}</p>
          <p v-if="o.returnPhotoCount" class="mt-1 text-xs text-gray-600">{{ o.returnPhotoCount }} foto(s) anexada(s)</p>
          <div v-if="o.returnEvidence?.length" class="mt-2 flex flex-wrap gap-2">
            <template v-for="evidence in o.returnEvidence" :key="evidence.id">
              <img v-if="evidenceUrls[evidence.id]" :src="evidenceUrls[evidence.id]" alt="Comprovante da devolução" class="h-20 w-20 rounded border object-cover" />
              <span v-else class="flex h-20 w-20 items-center justify-center rounded border bg-gray-100 text-center text-[10px] text-gray-500">Comprovante indisponível</span>
            </template>
          </div>
          <p v-if="o.driverReturnedAt" class="mt-2 rounded bg-blue-50 p-2 text-xs text-blue-800">
            ✓ Devolução informada — aguardando a loja confirmar.
          </p>
          <div class="mt-2 flex flex-wrap gap-2 text-sm">
            <button v-if="!o.driverReturnedAt" class="rounded bg-black px-2 py-1 text-white" @click="markReturned(o)">Devolvi na loja</button>
            <label v-if="(o.returnPhotoCount ?? 0) < 2" class="cursor-pointer rounded border px-2 py-1" :class="uploadingReturnFor === o.id && 'opacity-50'">
              {{ uploadingReturnFor === o.id ? 'Enviando…' : '📷 Anexar foto' }}
              <input class="hidden" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" :disabled="uploadingReturnFor === o.id" @change="uploadReturnPhoto(o, $event)" />
            </label>
            <span v-else class="rounded bg-gray-100 px-2 py-1 text-xs">2 fotos anexadas</span>
          </div>
        </li>
      </ul>
    </section>

    <section>
      <h2 class="font-bold">Coletar na loja ({{ toCollect.length }} avulsa(s), {{ batchPickups.length }} pacote(s))</h2>
      <ul class="mt-2 space-y-2">
        <li v-for="batch in batchPickups" :key="batch.batchId" class="rounded border border-blue-300 bg-blue-50 p-3">
          <p class="font-semibold">📦 Pacote — {{ batch.deliveries.length }} entregas</p>
          <p class="text-xs text-gray-500">{{ batch.storeName }} · coleta: {{ batch.storeAddressText }}</p>
          <p class="text-xs text-gray-500">
            {{ batch.ready ? 'Todos os pedidos estão prontos.' : 'Aguardando todos os pedidos ficarem prontos.' }}
          </p>
          <div class="mt-2 flex flex-wrap gap-2 text-sm">
            <a :href="waze(batch.deliveries[0]!.storeLat, batch.deliveries[0]!.storeLng)" target="_blank" class="rounded border px-2 py-1 underline">Waze loja</a>
            <a :href="`https://wa.me/55${batch.deliveries[0]!.storePhone}`" target="_blank" class="rounded border px-2 py-1 underline">WhatsApp loja</a>
            <button v-if="batch.ready && !pickupProofs[batch.batchId]" :disabled="handoffBusy === batch.batchId" class="rounded border px-2 py-1" @click="loadPickupProof('batches', batch.batchId)">Ver confirmação de coleta</button>
            <template v-if="pickupProofs[batch.batchId]">
              <strong class="rounded bg-white px-2 py-1 font-mono text-lg tracking-widest">PIN {{ pickupProofs[batch.batchId]!.pin }}</strong>
              <button v-if="pickupProofs[batch.batchId]!.mode === 'NONE'" class="rounded bg-black px-2 py-1 text-white" @click="actBatch(batch.batchId, 'collect')">Coletei tudo</button>
              <span v-else-if="pickupProofs[batch.batchId]!.mode === 'CLICK'" class="rounded bg-white px-2 py-1">Informe o PIN à loja e aguarde a confirmação.</span>
              <button v-else class="rounded bg-black px-2 py-1 text-white" @click="scanningFor = batch.batchId">Ler QR da loja</button>
            </template>
            <button class="rounded border border-red-400 px-2 py-1 text-red-600" @click="actBatch(batch.batchId, 'release')">Liberar pacote</button>
          </div>
        </li>
        <li v-for="o in toCollect" :key="o.id" class="rounded border p-3">
          <p class="font-semibold">{{ o.storeName }}</p>
          <RouterLink :to="`/entregas/${o.id}/conversas`" class="text-sm underline">Conversas<span v-if="o.conversationUnreadCount"> ({{ o.conversationUnreadCount }} não lidas)</span></RouterLink>
          <p class="text-xs text-gray-500">Coleta: {{ o.storeAddressText }} · {{ ORDER_STATUS_LABELS[o.status] }}</p>
          <p v-if="o.addressText" class="text-xs text-gray-500">
            Entrega: {{ o.addressText }}<template v-if="o.addressReference"> · {{ o.addressReference }}</template>
          </p>
          <p class="text-xs" :class="isPaidOnline(o.paymentMethod) ? 'font-semibold text-green-700' : ''">{{ paymentLine(o) }}</p>
          <div v-if="o.incident" class="mt-2 rounded border border-purple-300 bg-purple-50 p-2 text-xs"><strong>{{ o.incident.type }}</strong> · {{ o.incident.state }}<span v-if="o.incident.currentDeadlineAt" class="block">Prazo: {{ new Date(o.incident.currentDeadlineAt).toLocaleString('pt-BR') }}</span></div>
          <div v-if="o.routeChangeProposal" class="mt-2 rounded border border-blue-300 bg-blue-50 p-2 text-xs"><strong>Nova rota proposta</strong><span v-if="o.routeChangeProposal.responseDeadlineAt" class="block">Responder até {{ new Date(o.routeChangeProposal.responseDeadlineAt).toLocaleTimeString('pt-BR') }}</span><div class="mt-1 flex gap-2"><button class="rounded bg-black px-2 py-1 text-white" @click="decideRouteChange(o, true)">Aceitar</button><button class="rounded border px-2 py-1" @click="decideRouteChange(o, false)">Recusar</button></div></div>
          <div class="mt-2 flex flex-wrap gap-2 text-sm">
            <a :href="waze(o.storeLat, o.storeLng)" target="_blank" class="rounded border px-2 py-1 underline">Waze loja</a>
            <a :href="`https://wa.me/55${o.storePhone}`" target="_blank" class="rounded border px-2 py-1 underline">WhatsApp loja</a>
            <button v-if="!o.driverArrivedAt" class="rounded border border-blue-500 px-2 py-1 text-blue-700" @click="arrive(o)">📍 Cheguei na loja</button>
            <span v-else class="rounded bg-blue-100 px-2 py-1 text-xs">📍 chegada registrada</span>
            <button v-if="collectible(o) && !pickupProofs[o.id]" :disabled="handoffBusy === o.id" class="rounded border px-2 py-1" @click="loadPickupProof('orders', o.id)">Ver confirmação de coleta</button>
            <template v-if="pickupProofs[o.id]">
              <strong class="rounded bg-gray-50 px-2 py-1 font-mono text-lg tracking-widest">PIN {{ pickupProofs[o.id]!.pin }}</strong>
              <button v-if="pickupProofs[o.id]!.mode === 'NONE'" class="rounded bg-black px-2 py-1 text-white" @click="act(o, 'collect')">Coletei</button>
              <span v-else-if="pickupProofs[o.id]!.mode === 'CLICK'" class="rounded bg-blue-50 px-2 py-1">Informe o PIN à loja e aguarde a confirmação.</span>
              <button v-else class="rounded bg-black px-2 py-1 text-white" @click="scanningFor = o.id">Ler QR da loja</button>
            </template>
            <span v-else-if="waiting(o)" class="rounded bg-yellow-100 px-2 py-1 text-xs">aguardando ficar pronto...</span>
            <button class="rounded border border-red-400 px-2 py-1 text-red-600" @click="act(o, 'release')">Liberar</button>
            <button class="rounded border border-orange-500 px-2 py-1 text-orange-700" :disabled="incidentBusy === o.id" @click="cannotContinueDelivery(o)">Não posso continuar</button>
            <button :data-testid="`unsafe-before-pickup-${o.id}`" class="rounded border border-red-600 px-2 py-1 text-red-700" :disabled="incidentBusy === o.id" @click="openAttemptIncident(o, 'UNSAFE_DELIVERY')">Local inseguro</button>
            <button v-if="o.activeRecoveryRunId" class="rounded border border-purple-500 px-2 py-1 text-purple-700" :disabled="incidentBusy === o.id" @click="showRescueProof(o)">Código do resgate</button>
          </div>
        </li>
      </ul>
      <p v-if="toCollect.length === 0" class="mt-1 text-sm text-gray-500">Nada pra coletar.</p>
    </section>

    <section>
      <h2 class="font-bold">Entregar ({{ toDeliver.length }})</h2>
      <ul class="mt-2 space-y-2">
        <li v-for="o in toDeliver" :key="o.id" class="rounded border border-green-500 p-3">
          <p class="font-semibold">{{ o.customerName }}</p>
          <RouterLink :to="`/entregas/${o.id}/conversas`" class="text-sm underline">Conversas<span v-if="o.conversationUnreadCount"> ({{ o.conversationUnreadCount }} não lidas)</span></RouterLink>
          <p class="text-xs text-gray-500">
            Entrega: {{ o.addressText }}<template v-if="o.addressReference"> · {{ o.addressReference }}</template>
          </p>
          <p class="text-xs" :class="isPaidOnline(o.paymentMethod) ? 'font-semibold text-green-700' : ''">{{ paymentLine(o) }}</p>
          <p v-if="o.note" class="text-xs italic">Obs: {{ o.note }}</p>
          <div v-if="o.incident" class="mt-2 rounded border border-purple-300 bg-purple-50 p-2 text-xs"><strong>{{ o.incident.type }}</strong> · {{ o.incident.state }}<span v-if="o.incident.currentDeadlineAt" class="block">Prazo: {{ new Date(o.incident.currentDeadlineAt).toLocaleString('pt-BR') }}</span><label v-if="o.incident.isOriginDriver && o.incident.type === 'GOODS_DAMAGED_IN_TRANSIT'" class="mt-1 inline-block cursor-pointer rounded border px-2 py-1">Adicionar foto<input class="hidden" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" @change="uploadIncidentEvidence(o, $event)" /></label></div>
          <div v-if="o.routeChangeProposal" class="mt-2 rounded border border-blue-300 bg-blue-50 p-2 text-xs"><strong>Nova rota proposta</strong><span v-if="o.routeChangeProposal.responseDeadlineAt" class="block">Responder até {{ new Date(o.routeChangeProposal.responseDeadlineAt).toLocaleTimeString('pt-BR') }}</span><div class="mt-1 flex gap-2"><button class="rounded bg-black px-2 py-1 text-white" @click="decideRouteChange(o, true)">Aceitar</button><button class="rounded border px-2 py-1" @click="decideRouteChange(o, false)">Recusar</button></div></div>
          <div class="mt-2 flex flex-wrap gap-2 text-sm">
            <a v-if="o.addressLat && o.addressLng" :href="waze(o.addressLat, o.addressLng)" target="_blank" class="rounded border px-2 py-1 underline">Waze cliente</a>
            <a v-if="wa(o.customerPhone)" :href="wa(o.customerPhone)!" target="_blank" class="rounded border px-2 py-1 underline">WhatsApp cliente</a>
            <input v-model="deliveryCodes[o.id]" inputmode="numeric" maxlength="6" pattern="[0-9]{6}" aria-label="Código de recebimento do cliente" placeholder="Código de 6 dígitos" class="min-w-0 flex-1 rounded border p-2" />
            <button :disabled="!/^[0-9]{6}$/.test(deliveryCodes[o.id] ?? '') || handoffBusy === o.id" class="rounded bg-green-600 px-2 py-1 text-white disabled:opacity-40" @click="deliver(o)">Finalizar entrega</button>
            <button class="rounded border border-blue-500 px-2 py-1 text-blue-700" :disabled="incidentBusy === o.id" @click="arriveCustomerForIncident(o)">Cheguei ao cliente</button>
            <select aria-label="Registrar problema na entrega" class="rounded border p-1" :disabled="incidentBusy === o.id" @change="if (($event.target as HTMLSelectElement).value) { openAttemptIncident(o, ($event.target as HTMLSelectElement).value as 'CUSTOMER_UNAVAILABLE' | 'WRONG_ADDRESS' | 'REFUSED_PAYMENT' | 'UNSAFE_DELIVERY'); ($event.target as HTMLSelectElement).value = '' }"><option value="">Problema…</option><option value="CUSTOMER_UNAVAILABLE">Cliente ausente</option><option value="WRONG_ADDRESS">Endereço incorreto</option><option value="REFUSED_PAYMENT">Pagamento recusado</option><option value="UNSAFE_DELIVERY">Local inseguro</option></select>
            <button class="rounded border border-orange-500 px-2 py-1 text-orange-700" :disabled="incidentBusy === o.id" @click="cannotContinueDelivery(o)">Veículo/problema de rota</button>
            <button v-if="o.activeRecoveryRunId" class="rounded border border-purple-500 px-2 py-1 text-purple-700" :disabled="incidentBusy === o.id" @click="showRescueProof(o)">Código do resgate</button>
            <label class="cursor-pointer rounded border border-red-500 px-2 py-1 text-red-700">Carga avariada<input class="hidden" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" :disabled="incidentBusy === o.id" @change="reportDamage(o, $event)" /></label>
          </div>
        </li>
      </ul>
      <p v-if="toDeliver.length === 0" class="mt-1 text-sm text-gray-500">Nada em rota.</p>
    </section>

    <div v-if="scanningFor" class="fixed inset-0 z-20 flex items-center justify-center bg-black/60 p-4">
      <div class="w-full max-w-md rounded bg-white p-3">
        <PickupQrScanner @decoded="consumeQr" @cancel="scanningFor = null" @error="error = 'Câmera indisponível. Peça à loja a confirmação manual.'" />
      </div>
    </div>

    <details @toggle="onHistoryToggle">
      <summary class="cursor-pointer font-semibold">Histórico ({{ history.length }})</summary>
      <ul class="mt-2 space-y-1 text-sm">
        <li v-for="o in history" :key="o.id" class="flex justify-between gap-2 rounded border p-2">
          <span>{{ o.storeName }} -> {{ o.customerName }} · {{ ORDER_STATUS_LABELS[o.status] }}<span v-if="o.returnedAt" class="mt-1 block text-xs text-green-700">Devolução confirmada · pagamento liberado</span></span>
          <RouterLink :to="`/entregas/${o.id}/conversas`" class="underline">Conversas<span v-if="o.conversationUnreadCount"> ({{ o.conversationUnreadCount }})</span></RouterLink>
          <span>{{ o.deliveryFeeCents != null ? formatBRL(o.deliveryFeeCents) : '-' }}</span>
        </li>
      </ul>
    </details>

    <div v-if="failFor" class="fixed inset-0 z-10 flex items-center justify-center bg-black/40" @click.self="failFor = null">
      <div class="w-full max-w-sm rounded bg-white p-4">
        <h3 class="font-bold">Não consegui entregar</h3>
        <select v-model="failReason" class="mt-2 w-full rounded border p-2">
          <option v-for="r in DELIVERY_FAIL_REASONS" :key="r" :value="r">{{ DELIVERY_FAIL_REASON_LABELS[r] }}</option>
        </select>
        <textarea v-model="failNote" placeholder="Detalhe (opcional)" class="mt-2 w-full rounded border p-2"></textarea>
        <p class="mt-1 text-xs text-gray-500">O produto deve voltar pra loja.</p>
        <div class="mt-3 flex gap-2">
          <button class="flex-1 rounded border p-2" @click="failFor = null">Voltar</button>
          <button class="flex-1 rounded bg-red-600 p-2 text-white" @click="submitFail">Confirmar falha</button>
        </div>
      </div>
    </div>
  </main>
</template>
