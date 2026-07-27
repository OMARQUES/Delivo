<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  createAdaptiveRefresh,
  operationalPollingEnabled,
  operationalPollingIntervalMs,
  type AdaptiveRefreshController,
  type RefreshRunContext,
} from '@delivery/shared'
import { formatBRL } from '@delivery/shared/constants'
import { api } from '../../lib/api'
import { webPushFor } from '../../lib/push'

/**
 * OPS-EXCEPTIONS-01 phase 10: the Store's operational screen over the unified core.
 *
 * The unit of work is a fulfillment task. READY tasks with no active job are dispatchable: the
 * Store selects 1..N and they become ONE delivery job (a "package" is simply a job with several
 * tasks). In-flight tasks show their job, driver and frozen pay, with pickup confirmation per job.
 * Returns are return obligations; incidents and the commercial preparation lifecycle are decided
 * here. /loja/pedidos is deliberately read-only.
 */

type TaskIncident = { id: string; family: string; type: string; visibility: string; currentDeadlineAt: string | null }
type TaskCard = {
  taskId: string
  orderId: string
  orderStatus: 'AWAITING_PAYMENT' | 'PENDING' | 'ACCEPTED' | 'PREPARING' | 'READY' | 'FULFILLING' | 'DELIVERED' | 'NOT_FULFILLED' | 'CANCELLED'
  cancelRequestedAt: string | null
  cancelRequestNote: string | null
  status: 'PLANNED' | 'READY' | 'ACTIVE' | 'AWAITING_RETURN' | 'AWAITING_RESOLUTION'
  origin: string
  fulfillment: 'DELIVERY' | 'PICKUP'
  customerName: string
  destAddressText: string | null
  destAddressReference: string | null
  totalCents: number
  paymentMethod: string
  jobId: string | null
  jobStatus: string | null
  pickupSource: 'STORE' | 'DRIVER' | null
  target: string | null
  assignmentId: string | null
  driverUserId: string | null
  driverName: string | null
  pickupMode: 'CLICK' | 'QR' | 'NONE' | null
  payCents: number | null
  dispatchable: boolean
  incident: TaskIncident | null
}
type ReturnCard = {
  obligationId: string
  taskId: string
  orderId: string
  status: string
  driverName: string | null
  driverReturnedAt: string | null
  totalPayCents: number | null
}
type IncidentCard = {
  id: string
  family: string
  type: string
  visibility: string
  orderId: string
  affectedTaskId: string | null
  currentDeadlineAt: string | null
}
type Fulfillment = { tasks: TaskCard[]; returns: ReturnCard[]; incidents: IncidentCard[]; nextCursor: string | null }
type PickupProof = { mode: 'CLICK' | 'QR' | 'NONE'; pin: string; qrToken: string | null; qrExpiresAt: string | null }
type DriverOption = { driverUserId: string; name: string }
type AmendmentEditor = {
  id: string
  status: string
  items: Array<{ id: string; nameSnapshot: string; quantity: number }>
  amendment: null | {
    id: string
    items: Array<{ nameSnapshot: string; oldQuantity: number; newQuantity: number }>
  }
}

const tasks = ref<TaskCard[]>([])
const returns = ref<ReturnCard[]>([])
const incidents = ref<IncidentCard[]>([])
const nextCursor = ref<string | null>(null)
const loadingMore = ref(false)
const drivers = ref<DriverOption[]>([])
const error = ref('')
const busy = ref<string | null>(null)
const selected = ref<Set<string>>(new Set())
const target = ref<'GENERAL' | 'OWN' | 'SPECIFIC'>('GENERAL')
const specificDriver = ref('')
const pickupProofs = ref<Record<string, PickupProof>>({})
const handoffCodes = ref<Record<string, string>>({})
const amendmentEditor = ref<AmendmentEditor | null>(null)
const amendmentQuantities = ref<Record<string, number>>({})
const amendmentNote = ref('')
const cancelOrderId = ref<string | null>(null)
const cancelReason = ref('')
let coordinator: AdaptiveRefreshController | undefined
let disposeHealth: (() => void) | undefined
const push = webPushFor('STORE')
const pollingEnabled = operationalPollingEnabled(import.meta.env.VITE_DISABLE_POLLING)
const pollingIntervalMs = operationalPollingIntervalMs(import.meta.env.VITE_OPERATIONAL_POLL_INTERVAL_MS)

function refresh(): Promise<void> {
  return coordinator?.refresh() ?? Promise.resolve()
}

async function load(ctx: RefreshRunContext): Promise<void> {
  try {
    const snapshot = await api<Fulfillment>('/store/me/fulfillment')
    if (ctx.isStale()) return
    tasks.value = snapshot.tasks
    returns.value = snapshot.returns
    incidents.value = snapshot.incidents
    nextCursor.value = snapshot.nextCursor
    // Drop selections that are no longer dispatchable (accepted elsewhere, cancelled, …).
    const stillSelectable = new Set(snapshot.tasks.filter((t) => t.dispatchable).map((t) => t.taskId))
    selected.value = new Set([...selected.value].filter((id) => stillSelectable.has(id)))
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
    const snapshot = await api<Fulfillment>(
      `/store/me/fulfillment?cursor=${encodeURIComponent(cursor)}`,
    )
    if (nextCursor.value !== cursor) return
    tasks.value = appendUnique(tasks.value, snapshot.tasks, (task) => task.taskId)
    returns.value = appendUnique(returns.value, snapshot.returns, (item) => item.obligationId)
    incidents.value = appendUnique(incidents.value, snapshot.incidents, (incident) => incident.id)
    nextCursor.value = snapshot.nextCursor
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Não foi possível carregar mais operações.'
  } finally {
    loadingMore.value = false
  }
}

function onStorePush(event: Event) {
  const detail = (event as CustomEvent<{ topic?: string }>).detail
  if (detail?.topic === 'store-orders' || detail?.topic === 'store-incidents') void refresh()
}

onMounted(async () => {
  coordinator = createAdaptiveRefresh({
    load, intervalMs: pollingIntervalMs, pollingEnabled, pushHealth: () => push.health(),
  })
  void coordinator.start()
  disposeHealth = push.subscribeHealth(() => coordinator?.syncHealth())
  window.addEventListener('delivery:push', onStorePush)
  try {
    const list = await api<{ links: { driverUserId: string; name: string; status: string }[] }>('/store/me/driver-management')
    drivers.value = list.links.filter((l) => l.status === 'CONFIRMED').map((l) => ({ driverUserId: l.driverUserId, name: l.name }))
  } catch {
    // The specific-driver option simply stays empty when the link list is unavailable.
  }
})
onBeforeUnmount(() => {
  coordinator?.dispose()
  disposeHealth?.()
  window.removeEventListener('delivery:push', onStorePush)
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

function toggle(taskId: string) {
  const next = new Set(selected.value)
  if (next.has(taskId)) next.delete(taskId)
  else next.add(taskId)
  selected.value = next
}

async function dispatchSelected() {
  const taskIds = [...selected.value]
  if (taskIds.length === 0) return
  await run('dispatch', async () => {
    await api('/store/me/delivery-jobs', {
      method: 'POST',
      body: JSON.stringify({
        taskIds,
        target: target.value,
        ...(target.value === 'SPECIFIC' && specificDriver.value ? { requestedDriverId: specificDriver.value } : {}),
      }),
    })
    selected.value = new Set()
  }, 'Não foi possível despachar.')
}

async function withdraw(jobId: string) {
  await run(jobId, () => api(`/store/me/delivery-jobs/${jobId}/withdraw`, { method: 'POST' }), 'Não foi possível retirar a oferta.')
}

async function loadPickupProof(jobId: string) {
  await run(jobId, async () => {
    pickupProofs.value[jobId] = await api<PickupProof>(`/store/me/delivery-jobs/${jobId}/pickup-proof`, { method: 'POST', body: '{}' })
  }, 'Não foi possível carregar a confirmação.')
}

async function confirmPickup(jobId: string, method: 'CLICK' | 'QR_FALLBACK') {
  await run(jobId, () => api(`/store/me/delivery-jobs/${jobId}/pickup-confirm`, {
    method: 'POST', body: JSON.stringify({ method }),
  }).then(() => { delete pickupProofs.value[jobId] }), 'Não foi possível confirmar a coleta.')
}

async function counterHandoff(t: TaskCard) {
  const code = handoffCodes.value[t.taskId] ?? ''
  if (!/^\d{6}$/.test(code)) return
  await run(t.taskId, () => api(`/store/me/fulfillment-tasks/${t.taskId}/handoff`, {
    method: 'POST', body: JSON.stringify({ code }),
  }).then(() => { delete handoffCodes.value[t.taskId] }), 'Código inválido ou confirmação indisponível.')
}

async function noShow(jobId: string) {
  await run(jobId, () => api(`/store/me/delivery-jobs/${jobId}/driver-no-show`, {
    method: 'POST', body: JSON.stringify({ requestId: rid() }),
  }), 'Não foi possível registrar o não comparecimento.')
}

async function decideReturn(r: ReturnCard, action: 'confirm' | 'waive') {
  await run(r.obligationId, () => api(`/store/me/return-obligations/${r.obligationId}/${action}`, { method: 'POST' }),
    'Não foi possível concluir a devolução.')
}

async function resolveDamage(incident: IncidentCard, resolution: 'REPLACEMENT' | 'REFUND' | 'CONTEST') {
  await run(incident.id, () => api(`/store/me/incidents/${incident.id}/damage-resolution`, {
    method: 'POST', body: JSON.stringify({ resolution }),
  }), 'Não foi possível resolver a avaria.')
}

async function decideClaim(incident: IncidentCard, decision: 'REFUND_EXACT' | 'START_CORRECTION' | 'CONTEST') {
  await run(incident.id, () => api(`/store/me/incidents/${incident.id}/claim-decision`, {
    method: 'POST', body: JSON.stringify({ decision }),
  }), 'Não foi possível decidir a reclamação.')
}

const nextCommercialStatus = {
  PENDING: { to: 'ACCEPTED', label: 'Aceitar pedido' },
  ACCEPTED: { to: 'PREPARING', label: 'Iniciar preparo' },
  PREPARING: { to: 'READY', label: 'Marcar pronto' },
} as const

async function advanceOrder(t: TaskCard) {
  const transition = nextCommercialStatus[t.orderStatus as keyof typeof nextCommercialStatus]
  if (!transition) return
  await run(`order:${t.orderId}`, () => api(`/store/me/orders/${t.orderId}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ to: transition.to }),
  }), 'Não foi possível avançar o pedido.')
}

async function decideCancellation(t: TaskCard, approve: boolean) {
  await run(`order:${t.orderId}`, () => api(
    `/store/me/orders/${t.orderId}/cancel-request/${approve ? 'approve' : 'deny'}`,
    { method: 'POST' },
  ), 'Não foi possível responder ao cancelamento.')
}

async function openAmendment(t: TaskCard) {
  if (busy.value) return
  busy.value = `order:${t.orderId}`
  error.value = ''
  try {
    const order = await api<AmendmentEditor>(`/store/me/orders/${t.orderId}`)
    amendmentEditor.value = order
    amendmentQuantities.value = Object.fromEntries(order.items.map((item) => [item.id, item.quantity]))
    amendmentNote.value = ''
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Não foi possível abrir os itens.'
  } finally {
    busy.value = null
  }
}

async function submitAmendment() {
  const editor = amendmentEditor.value
  if (!editor) return
  const items = editor.items
    .map((item) => ({
      orderItemId: item.id,
      newQuantity: amendmentQuantities.value[item.id] ?? item.quantity,
      oldQuantity: item.quantity,
    }))
    .filter((item) => item.newQuantity < item.oldQuantity)
    .map(({ orderItemId, newQuantity }) => ({ orderItemId, newQuantity }))
  if (items.length === 0) {
    error.value = 'Reduza a quantidade de pelo menos um item.'
    return
  }
  await run(`order:${editor.id}`, () => api(`/store/me/orders/${editor.id}/amendments`, {
    method: 'POST',
    body: JSON.stringify({
      items,
      ...(amendmentNote.value.trim() ? { note: amendmentNote.value.trim() } : {}),
    }),
  }).then(() => { amendmentEditor.value = null }), 'Não foi possível enviar a alteração.')
}

async function withdrawAmendment() {
  const editor = amendmentEditor.value
  if (!editor?.amendment) return
  await run(`order:${editor.id}`, () => api(`/store/me/orders/${editor.id}/amendments/current`, {
    method: 'DELETE',
  }).then(() => { amendmentEditor.value = null }), 'Não foi possível retirar a alteração.')
}

function openCancellation(t: TaskCard) {
  cancelOrderId.value = t.orderId
  cancelReason.value = ''
}

async function cancelOrder(t: TaskCard) {
  const reason = cancelReason.value.trim()
  if (cancelOrderId.value !== t.orderId || !reason) return
  await run(`order:${t.orderId}`, () => api(`/store/me/orders/${t.orderId}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ to: 'CANCELLED', reason }),
  }).then(() => {
    cancelOrderId.value = null
    cancelReason.value = ''
  }), 'Não foi possível cancelar o pedido.')
}

const dispatchable = computed(() => tasks.value.filter((t) => t.dispatchable))
const inFlight = computed(() => tasks.value.filter((t) => t.jobId !== null && t.status !== 'AWAITING_RETURN'))
const waiting = computed(() => tasks.value.filter((t) => !t.dispatchable && t.jobId === null && t.origin !== 'ORIGINAL'))
const counterPickups = computed(() => tasks.value.filter((t) => t.fulfillment === 'PICKUP' && t.status === 'ACTIVE'))
const commercialOrders = computed(() => {
  const byOrder = new Map<string, TaskCard>()
  for (const task of tasks.value) {
    if (task.origin === 'ORIGINAL' && !byOrder.has(task.orderId)) byOrder.set(task.orderId, task)
  }
  return [...byOrder.values()].filter((task) =>
    task.cancelRequestedAt !== null || task.orderStatus in nextCommercialStatus)
})
const addressOf = (t: TaskCard) => t.destAddressText ?? 'Retirada no balcão'
</script>

<template>
  <main class="mx-auto max-w-3xl space-y-4 p-4">
    <h1 class="text-xl font-bold">Operação</h1>
    <p v-if="error" class="text-sm text-red-600">{{ error }}</p>

    <section v-if="commercialOrders.length" aria-labelledby="commercial-orders">
      <h2 id="commercial-orders" class="font-semibold">Receber e preparar ({{ commercialOrders.length }})</h2>
      <ul class="mt-2 divide-y border-y">
        <li v-for="t in commercialOrders" :key="t.orderId" class="py-3 text-sm">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p class="font-medium">{{ t.customerName }} · {{ formatBRL(t.totalCents) }}</p>
              <p class="text-xs text-gray-500">{{ addressOf(t) }}</p>
            </div>
            <div v-if="!t.cancelRequestedAt" class="flex flex-wrap justify-end gap-2">
              <button
                v-if="nextCommercialStatus[t.orderStatus as keyof typeof nextCommercialStatus]"
                class="rounded bg-black px-3 py-1 text-white"
                :disabled="busy === `order:${t.orderId}`"
                @click="advanceOrder(t)"
              >
                {{ nextCommercialStatus[t.orderStatus as keyof typeof nextCommercialStatus]!.label }}
              </button>
              <button
                v-if="t.orderStatus === 'ACCEPTED' || t.orderStatus === 'PREPARING'"
                class="rounded border px-2 py-1"
                :disabled="busy === `order:${t.orderId}`"
                @click="openAmendment(t)"
              >
                Ajustar itens
              </button>
              <button
                class="rounded border border-red-400 px-2 py-1 text-red-700"
                :disabled="busy === `order:${t.orderId}`"
                @click="openCancellation(t)"
              >
                Cancelar pedido
              </button>
            </div>
          </div>
          <div v-if="t.cancelRequestedAt" class="mt-2 border-l-4 border-orange-400 pl-3">
            <p class="font-medium">Cliente solicitou cancelamento</p>
            <p v-if="t.cancelRequestNote" class="text-gray-700">{{ t.cancelRequestNote }}</p>
            <div class="mt-2 flex flex-wrap gap-2">
              <button
                class="rounded bg-red-700 px-2 py-1 text-white"
                :disabled="busy === `order:${t.orderId}`"
                @click="decideCancellation(t, true)"
              >
                Aprovar cancelamento
              </button>
              <button
                class="rounded border px-2 py-1"
                :disabled="busy === `order:${t.orderId}`"
                @click="decideCancellation(t, false)"
              >
                Negar cancelamento
              </button>
            </div>
          </div>
          <div v-if="cancelOrderId === t.orderId" class="mt-2 flex flex-wrap items-center gap-2 border-l-4 border-red-500 pl-3">
            <input
              v-model="cancelReason"
              aria-label="Motivo do cancelamento"
              maxlength="500"
              placeholder="Informe o motivo"
              class="min-w-52 flex-1 rounded border p-2"
            />
            <button
              class="rounded bg-red-700 px-2 py-1 text-white disabled:opacity-40"
              :disabled="!cancelReason.trim() || busy === `order:${t.orderId}`"
              @click="cancelOrder(t)"
            >
              Confirmar cancelamento
            </button>
            <button class="rounded border px-2 py-1" @click="cancelOrderId = null">Voltar</button>
          </div>
        </li>
      </ul>
    </section>

    <section v-if="incidents.length" class="rounded border border-purple-400 bg-purple-50 p-3">
      <h2 class="font-semibold">⚠️ Incidentes abertos ({{ incidents.length }})</h2>
      <ul class="mt-2 space-y-2">
        <li v-for="i in incidents" :key="i.id" class="rounded border border-purple-300 bg-white p-2 text-sm">
          <p><strong>{{ i.type }}</strong> · {{ i.family }}</p>
          <p v-if="i.currentDeadlineAt" class="text-xs text-gray-600">Prazo: {{ new Date(i.currentDeadlineAt).toLocaleString('pt-BR') }}</p>
          <div v-if="i.family === 'CARGO_DAMAGE'" class="mt-1 flex flex-wrap gap-2">
            <button class="rounded bg-black px-2 py-1 text-xs text-white" :disabled="busy === i.id" @click="resolveDamage(i, 'REPLACEMENT')">Reenviar</button>
            <button class="rounded border px-2 py-1 text-xs" :disabled="busy === i.id" @click="resolveDamage(i, 'REFUND')">Reembolsar</button>
            <button class="rounded border px-2 py-1 text-xs" :disabled="busy === i.id" @click="resolveDamage(i, 'CONTEST')">Contestar</button>
          </div>
          <div v-else-if="i.family === 'ITEM_CLAIM'" class="mt-1 flex flex-wrap gap-2">
            <button class="rounded bg-black px-2 py-1 text-xs text-white" :disabled="busy === i.id" @click="decideClaim(i, 'START_CORRECTION')">Reenviar item</button>
            <button class="rounded border px-2 py-1 text-xs" :disabled="busy === i.id" @click="decideClaim(i, 'REFUND_EXACT')">Reembolsar</button>
            <button class="rounded border px-2 py-1 text-xs" :disabled="busy === i.id" @click="decideClaim(i, 'CONTEST')">Contestar</button>
          </div>
        </li>
      </ul>
    </section>

    <section v-if="returns.length" class="rounded border border-yellow-500 bg-yellow-50 p-3">
      <h2 class="font-semibold">📦 Devoluções ({{ returns.length }})</h2>
      <ul class="mt-2 space-y-2">
        <li v-for="r in returns" :key="r.obligationId" class="rounded border border-yellow-300 bg-white p-2 text-sm">
          <p>{{ r.driverName ?? 'Entregador' }} · {{ r.status }}</p>
          <p v-if="r.driverReturnedAt" class="text-xs text-blue-800">Entregador informou a devolução — confira e confirme.</p>
          <p v-if="r.totalPayCents" class="text-xs text-gray-600">Compensação: {{ formatBRL(r.totalPayCents) }}</p>
          <div class="mt-1 flex gap-2">
            <button class="rounded bg-black px-2 py-1 text-xs text-white" :disabled="busy === r.obligationId" @click="decideReturn(r, 'confirm')">Recebi de volta</button>
            <button class="rounded border px-2 py-1 text-xs" :disabled="busy === r.obligationId" @click="decideReturn(r, 'waive')">Dispensar</button>
          </div>
        </li>
      </ul>
    </section>

    <section class="rounded border border-dashed p-3">
      <h2 class="font-semibold">Despachar ({{ dispatchable.length }} pronta(s))</h2>
      <p v-if="dispatchable.length === 0" class="mt-1 text-sm text-gray-500">Nenhuma entrega pronta para despacho.</p>
      <ul v-else class="mt-2 space-y-1">
        <li v-for="t in dispatchable" :key="t.taskId" class="flex items-center gap-2 rounded border p-2 text-sm">
          <input
            :id="`sel-${t.taskId}`" type="checkbox" :checked="selected.has(t.taskId)"
            :aria-label="`Selecionar entrega de ${t.customerName}`" @change="toggle(t.taskId)"
          />
          <label :for="`sel-${t.taskId}`" class="flex-1 cursor-pointer">
            <span class="font-medium">{{ t.customerName }}</span>
            <span v-if="t.origin !== 'ORIGINAL'" class="ml-1 rounded bg-purple-100 px-1 text-xs text-purple-800">{{ t.origin }}</span>
            <span class="block text-xs text-gray-500">{{ addressOf(t) }}</span>
          </label>
        </li>
      </ul>
      <div v-if="dispatchable.length" class="mt-2 flex flex-wrap items-center gap-2 text-sm">
        <select v-model="target" aria-label="Destino do despacho" class="rounded border p-1">
          <option value="GENERAL">Pool geral</option>
          <option value="OWN">Meus entregadores</option>
          <option value="SPECIFIC">Entregador específico</option>
        </select>
        <select v-if="target === 'SPECIFIC'" v-model="specificDriver" aria-label="Entregador" class="rounded border p-1">
          <option value="">Escolha…</option>
          <option v-for="d in drivers" :key="d.driverUserId" :value="d.driverUserId">{{ d.name }}</option>
        </select>
        <button
          class="rounded bg-black px-3 py-1 text-white disabled:opacity-40"
          :disabled="selected.size === 0 || busy === 'dispatch' || (target === 'SPECIFIC' && !specificDriver)"
          @click="dispatchSelected"
        >Despachar {{ selected.size }} como 1 job</button>
      </div>
    </section>

    <section v-if="counterPickups.length">
      <h2 class="font-semibold">Retirada no balcão ({{ counterPickups.length }})</h2>
      <ul class="mt-2 space-y-2">
        <li v-for="t in counterPickups" :key="t.taskId" class="rounded border p-2 text-sm">
          <p class="font-medium">{{ t.customerName }} · {{ formatBRL(t.totalCents) }}</p>
          <div class="mt-1 flex flex-wrap items-center gap-2">
            <input
              v-model="handoffCodes[t.taskId]" inputmode="numeric" maxlength="6"
              :aria-label="`Código do cliente ${t.customerName}`" placeholder="Código de 6 dígitos"
              class="rounded border p-1 font-mono"
            />
            <button
              class="rounded bg-green-600 px-2 py-1 text-white disabled:opacity-40"
              :disabled="!/^[0-9]{6}$/.test(handoffCodes[t.taskId] ?? '') || busy === t.taskId"
              @click="counterHandoff(t)"
            >Entregar ao cliente</button>
          </div>
        </li>
      </ul>
    </section>

    <section>
      <h2 class="font-semibold">Em rota ({{ inFlight.length }})</h2>
      <p v-if="inFlight.length === 0" class="mt-1 text-sm text-gray-500">Nenhuma entrega em andamento.</p>
      <ul class="mt-2 space-y-2">
        <li v-for="t in inFlight" :key="t.taskId" class="rounded border p-2 text-sm">
          <p>
            <span class="font-medium">{{ t.customerName }}</span> ·
            {{ t.driverName ?? 'aguardando entregador' }} · {{ t.jobStatus }}
            <span v-if="t.payCents" class="text-xs text-gray-600">({{ formatBRL(t.payCents) }})</span>
          </p>
          <p class="text-xs text-gray-500">{{ addressOf(t) }}</p>
          <div v-if="t.incident" class="mt-1 rounded bg-purple-50 p-1 text-xs text-purple-900">
            Incidente: {{ t.incident.type }}
          </div>
          <div v-if="t.jobId" class="mt-1 flex flex-wrap gap-2">
            <template v-if="t.jobStatus === 'OFFERED' || t.jobStatus === 'PENDING'">
              <button class="rounded border border-red-400 px-2 py-1 text-xs text-red-600" :disabled="busy === t.jobId" @click="withdraw(t.jobId!)">Retirar oferta</button>
            </template>
            <template v-else-if="t.status === 'READY'">
              <button v-if="!pickupProofs[t.jobId]" class="rounded border px-2 py-1 text-xs" :disabled="busy === t.jobId" @click="loadPickupProof(t.jobId!)">Confirmar coleta</button>
              <template v-else>
                <strong class="rounded bg-gray-50 px-2 py-1 font-mono">PIN {{ pickupProofs[t.jobId]!.pin }}</strong>
                <button v-if="pickupProofs[t.jobId]!.mode === 'CLICK'" class="rounded bg-black px-2 py-1 text-xs text-white" :disabled="busy === t.jobId" @click="confirmPickup(t.jobId!, 'CLICK')">Entreguei ao entregador</button>
                <button v-else-if="pickupProofs[t.jobId]!.mode === 'QR'" class="rounded border px-2 py-1 text-xs" :disabled="busy === t.jobId" @click="confirmPickup(t.jobId!, 'QR_FALLBACK')">Confirmar sem QR</button>
                <span v-else class="text-xs text-gray-600">O entregador confirma a coleta.</span>
              </template>
              <button class="rounded border border-orange-400 px-2 py-1 text-xs text-orange-700" :disabled="busy === t.jobId" @click="noShow(t.jobId!)">Não apareceu</button>
            </template>
          </div>
        </li>
      </ul>
    </section>

    <section v-if="waiting.length">
      <h2 class="font-semibold">Aguardando preparo ({{ waiting.length }})</h2>
      <ul class="mt-2 space-y-1 text-sm text-gray-600">
        <li v-for="t in waiting" :key="t.taskId" class="rounded border p-2">
          {{ t.customerName }} · {{ t.status }}
        </li>
      </ul>
    </section>

    <button
      v-if="nextCursor"
      type="button"
      data-testid="load-more-fulfillment"
      class="w-full rounded border px-3 py-2 text-sm"
      :disabled="loadingMore"
      @click="loadMore"
    >
      {{ loadingMore ? 'Carregando…' : 'Carregar mais operações' }}
    </button>

    <div
      v-if="amendmentEditor"
      class="fixed inset-0 z-40 flex items-end justify-center bg-black/40 sm:items-center sm:p-4"
      @click.self="amendmentEditor = null"
    >
      <section role="dialog" aria-modal="true" aria-labelledby="amendment-title" class="w-full max-w-lg bg-white p-4 sm:rounded">
        <h2 id="amendment-title" class="font-semibold">Ajustar itens do pedido</h2>
        <template v-if="amendmentEditor.amendment">
          <p class="mt-2 text-sm">Alteração aguardando resposta do cliente.</p>
          <ul class="mt-2 text-sm">
            <li v-for="item in amendmentEditor.amendment.items" :key="item.nameSnapshot">
              {{ item.nameSnapshot }}: {{ item.oldQuantity }} → {{ item.newQuantity }}
            </li>
          </ul>
          <button class="mt-3 rounded border border-red-400 px-2 py-1 text-red-700" @click="withdrawAmendment">
            Retirar alteração
          </button>
        </template>
        <template v-else>
          <p class="mt-1 text-xs text-gray-600">Quantidades só podem ser reduzidas. Zero remove o item.</p>
          <div v-for="item in amendmentEditor.items" :key="item.id" class="mt-3 flex items-center gap-3">
            <label :for="`amend-${item.id}`" class="flex-1 text-sm">{{ item.nameSnapshot }} (atual: {{ item.quantity }})</label>
            <input
              :id="`amend-${item.id}`"
              v-model.number="amendmentQuantities[item.id]"
              type="number"
              min="0"
              :max="item.quantity"
              :aria-label="`Nova quantidade de ${item.nameSnapshot}`"
              class="w-20 rounded border p-1"
            />
          </div>
          <input v-model="amendmentNote" maxlength="500" placeholder="Motivo opcional" class="mt-3 w-full rounded border p-2 text-sm" />
          <button class="mt-3 rounded bg-black px-3 py-1 text-white" @click="submitAmendment">Enviar alteração</button>
        </template>
        <button class="ml-2 mt-3 rounded border px-3 py-1" @click="amendmentEditor = null">Fechar</button>
      </section>
    </div>
  </main>
</template>
