<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  createAdaptiveRefresh,
  operationalPollingEnabled,
  operationalPollingIntervalMs,
  type AdaptiveRefreshController,
  type RefreshRunContext,
} from '@delivery/shared'
import { webPushFor } from '../../lib/push'
import {
  BATCH_STATUS_LABELS,
  formatBRL,
  ORDER_STATUS_LABELS,
  PAYMENT_METHOD_LABELS,
  type BatchStatus,
  type OrderStatus,
  type PaymentMethod,
} from '@delivery/shared/constants'
import { api, apiBlob } from '../../lib/api'
import PickupQrProof from '../../components/PickupQrProof.vue'

type ReturnEvidenceDescriptor = {
  id: string
  contentType: 'image/jpeg' | 'image/png' | 'image/webp'
  createdAt: string
}

type OrderRow = {
  id: string
  status: OrderStatus
  fulfillment: 'DELIVERY' | 'PICKUP'
  driverId: string | null
  batchId: string | null
  driverRequestedAt: string | null
  driverRequestTarget: 'GENERAL' | 'OWN' | 'SPECIFIC' | null
  requestedDriverId: string | null
  driverRequestRefusedAt: string | null
  paymentMethod: PaymentMethod
  changeForCents: number | null
  totalCents: number
  createdAt: string
  customerName: string
  customerPhone: string | null
  isFirstOrder: boolean
  cancelRequestedAt: string | null
  cancelRequestNote: string | null
  addressText: string | null
  note: string | null
  taxId: string | null
  driverArrivedAt: string | null
  returnPendingAt: string | null
  returnedAt: string | null
  driverReturnedAt: string | null
  returnEvidence: ReturnEvidenceDescriptor[]
  conversationUnreadCount: number
}
type Batch = {
  id: string
  status: BatchStatus
  count: number
  feeTotalCents: number
  target: 'GENERAL' | 'OWN' | 'SPECIFIC'
  requestedDriverId: string | null
  refusedAt: string | null
}
type ActiveShift = { id: string; driverUserId: string; driverName: string }
type PickupProof = { mode: 'CLICK' | 'QR' | 'NONE'; pin: string; qrToken: string | null; qrExpiresAt: string | null }
type Detail = OrderRow & {
  subtotalCents: number
  deliveryFeeCents: number | null
  driverName: string | null
  driverPhone: string | null
  items: { id: string; nameSnapshot: string; quantity: number; totalCents: number; note: string | null; options: { id: string; label: string }[] }[]
  amendment: {
    id: string
    note: string | null
    refundCents: number
    newTotalCents: number
    items: { nameSnapshot: string; oldQuantity: number; newQuantity: number }[]
  } | null
}
type IncidentEvidenceDescriptor = { id: string; contentType: string; damageCategory: string | null; createdAt: string }
type StoreClaimComponent = { kind: 'ITEM' | 'OPTION'; orderItemId: string; orderItemOptionId: string | null; itemName: string; optionLabel: string | null; quantity: number }
type StoreIncident = { id: string; orderId: string; type: string; state: string; outcome: string | null; preference?: string | null; orderStatus?: string; orderCreatedAt?: string; customerName?: string; claimComponents?: StoreClaimComponent[]; currentDeadlineAt: string | null; selectedResolution: string | null; permittedCommands: string[]; correctionAddress: { id: string; label: string | null; addressText: string; reference: string | null } | null; evidence: IncidentEvidenceDescriptor[] }
type StoreFulfillmentRun = { runId: string; resourceKind: 'CORRECTION_RUN' | 'RESCUE_RUN'; status: string; legStatus: string; pickupMode: 'STORE_PICKUP' | 'CUSTOMER_PICKUP' | 'DRIVER_TRANSFER' | null; pickupConfirmationMode: 'CLICK' | 'QR' | 'NONE' | null; dispatchTarget: string | null; assigned: boolean; payCents: number; items: { name: string; quantity: number }[] }
type IncidentRead = { incidents: StoreIncident[]; orderCommands: string[]; fulfillmentRuns: StoreFulfillmentRun[]; routeChanges: { id: string; status: string; version: number }[] }

const active = ref<OrderRow[]>([])
const done = ref<OrderRow[]>([])
const returnRows = ref<OrderRow[]>([])
const incidentInbox = ref<StoreIncident[]>([])
const detail = ref<Detail | null>(null)
const detailIncidents = ref<StoreIncident[]>([])
const detailRuns = ref<StoreFulfillmentRun[]>([])
const detailOrderCommands = ref<string[]>([])
const incidentBusy = ref(false)
const correctionDestination = ref<'ORIGINAL_DELIVERY' | 'PROPOSED_DELIVERY' | 'CUSTOMER_PICKUP'>('ORIGINAL_DELIVERY')
const correctionDispatchTarget = ref<'GENERAL' | 'OWN' | 'SPECIFIC'>('GENERAL')
const correctionQty = ref<Record<string, number>>({})
const correctionOptionQty = ref<Record<string, number>>({})
const error = ref('')
const amending = ref(false)
const amendQty = ref<Record<string, number>>({})
const amendNote = ref('')
const selected = ref<Set<string>>(new Set())
const batches = ref<Batch[]>([])
const shifts = ref<ActiveShift[]>([])
const evidenceUrls = ref<Record<string, string>>({})
const incidentEvidenceUrls = ref<Record<string, string>>({})
const pickupProofs = ref<Record<string, PickupProof>>({})
const customerCodes = ref<Record<string, string>>({})
const handoffBusy = ref<string | null>(null)
const historyOpen = ref(false)
const historyLoaded = ref(false)
let historyStale = true
let knownPending = new Set<string>()
let firstLoad = true
let coordinator: AdaptiveRefreshController | undefined
let disposeHealth: (() => void) | undefined
let evidenceGeneration = 0
let incidentEvidenceGeneration = 0
const push = webPushFor('STORE')
type Operations = { active: OrderRow[]; returns: OrderRow[]; batches: Batch[]; shifts: ActiveShift[]; incidents?: StoreIncident[] }
const pollingEnabled = operationalPollingEnabled(import.meta.env.VITE_DISABLE_POLLING)
const pollingIntervalMs = operationalPollingIntervalMs(
  import.meta.env.VITE_OPERATIONAL_POLL_INTERVAL_MS,
)
function refresh(): Promise<void> {
  return coordinator?.refresh() ?? Promise.resolve()
}
async function syncEvidence(rows: OrderRow[]) {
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
  incidentEvidenceGeneration++
  for (const url of Object.values(incidentEvidenceUrls.value)) URL.revokeObjectURL(url)
  incidentEvidenceUrls.value = {}
}

async function syncIncidentEvidence(incidents: StoreIncident[]) {
  const generation = ++incidentEvidenceGeneration
  const descriptors = incidents.flatMap((incident) => incident.evidence ?? [])
  const wanted = new Set(descriptors.map((descriptor) => descriptor.id))
  const next = { ...incidentEvidenceUrls.value }
  for (const [id, url] of Object.entries(next)) {
    if (!wanted.has(id)) { URL.revokeObjectURL(url); delete next[id] }
  }
  await Promise.all(descriptors.map(async (descriptor) => {
    if (next[descriptor.id]) return
    try {
      const blob = await apiBlob(`/incident-evidence/${descriptor.id}`)
      const url = URL.createObjectURL(blob)
      if (generation !== incidentEvidenceGeneration) URL.revokeObjectURL(url)
      else next[descriptor.id] = url
    } catch { /* Evidence may expire or authorization may change during refresh. */ }
  }))
  if (generation === incidentEvidenceGeneration) incidentEvidenceUrls.value = next
}

function beep() {
  try {
    const ctx = new AudioContext()
    const osc = ctx.createOscillator()
    osc.type = 'square'
    osc.frequency.value = 880
    osc.connect(ctx.destination)
    osc.start()
    setTimeout(() => {
      osc.stop()
      ctx.close()
    }, 400)
  } catch {
    // Browser may block audio until user interaction.
  }
}

async function load(ctx: RefreshRunContext): Promise<void> {
  try {
    // One bounded hot snapshot: active orders, pending returns, batches, shifts.
    // Completed history stays cold and is loaded lazily when its disclosure opens.
    const ops = await api<Operations>('/store/me/operations')
    // A newer refresh or authoritative mutation superseded this response.
    if (ctx.isStale()) return
    const pendingIds = new Set(ops.active.filter((o) => o.status === 'PENDING').map((o) => o.id))
    if (!firstLoad && [...pendingIds].some((id) => !knownPending.has(id))) beep()
    knownPending = pendingIds
    firstLoad = false
    active.value = ops.active
    returnRows.value = ops.returns
    batches.value = ops.batches
    shifts.value = ops.shifts
    incidentInbox.value = ops.incidents ?? []
    selected.value = new Set([...selected.value].filter((id) => ops.active.some((o) => eligibleForBatch(o) && o.id === id)))
    await syncEvidence(ops.returns)
    if (detail.value) {
      const detailId = detail.value.id
      try {
        const [nextDetail, incidentResult] = await Promise.all([
          api<Detail>(`/store/me/orders/${detailId}`),
          api<IncidentRead>(`/store/me/orders/${detailId}/incidents`),
        ])
        if (ctx.isStale()) return
        // The operator may have opened another order while this detail was loading.
        if (detail.value?.id === detailId) {
          detail.value = nextDetail
          detailIncidents.value = incidentResult?.incidents ?? []
          detailOrderCommands.value = incidentResult?.orderCommands ?? []
          detailRuns.value = incidentResult?.fulfillmentRuns ?? []
          await syncIncidentEvidence(detailIncidents.value)
        }
      } catch {
        // Detalhe pode ter saído da janela; ignora.
      }
    }
    // Completed history is now stale; refresh it only while its disclosure is open.
    historyStale = true
    if (historyOpen.value) await loadHistory(ctx)
  } catch (e) {
    if (!ctx.isStale()) error.value = e instanceof Error ? e.message : 'Erro'
  }
}

/** Cold completed/cancelled history: loaded on first disclosure and when stale + open. */
async function loadHistory(ctx?: RefreshRunContext): Promise<void> {
  try {
    const rows = await api<OrderRow[]>('/store/me/orders?scope=done')
    if (ctx?.isStale()) return
    done.value = rows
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

function onStorePush(event: Event) {
  const detail = (event as CustomEvent<{ topic?: string }>).detail
  if (detail?.topic === 'store-orders' || detail?.topic === 'order-conversations') void refresh()
}

onMounted(() => {
  coordinator = createAdaptiveRefresh({
    load,
    intervalMs: pollingIntervalMs,
    pollingEnabled,
    pushHealth: () => push.health(),
  })
  void coordinator.start()
  disposeHealth = push.subscribeHealth(() => coordinator?.syncHealth())
  window.addEventListener('delivery:push', onStorePush)
})
onBeforeUnmount(() => {
  coordinator?.dispose()
  disposeHealth?.()
  window.removeEventListener('delivery:push', onStorePush)
  revokeEvidenceUrls()
})

const NEXT: Partial<Record<OrderStatus, { to: OrderStatus; label: string }[]>> = {
  PENDING: [{ to: 'ACCEPTED', label: 'Aceitar' }],
  ACCEPTED: [{ to: 'PREPARING', label: 'Em preparo' }],
  PREPARING: [{ to: 'READY', label: 'Pronto' }],
  READY: [
    { to: 'OUT_FOR_DELIVERY', label: 'Saiu p/ entrega' },
  ],
  OUT_FOR_DELIVERY: [{ to: 'DELIVERED', label: 'Entregue' }],
}

async function loadPickupProof(kind: 'orders' | 'batches', id: string) {
  handoffBusy.value = id; error.value = ''
  try { pickupProofs.value[id] = await api<PickupProof>(`/store/me/${kind}/${id}/pickup-proof`, { method: 'POST', body: '{}' }) }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível carregar a prova de coleta.' }
  finally { handoffBusy.value = null }
}

async function confirmPickup(kind: 'orders' | 'batches', id: string, method: 'CLICK' | 'QR_FALLBACK') {
  if (method === 'QR_FALLBACK' && !confirm('Use esta opção somente se a câmera/QR falhar. Confirmar manualmente a coleta?')) return
  handoffBusy.value = id; error.value = ''
  try {
    await api(`/store/me/${kind}/${id}/pickup-confirm`, { method: 'POST', body: JSON.stringify({ method }) })
    delete pickupProofs.value[id]
    await refresh()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível confirmar a coleta.' }
  finally { handoffBusy.value = null }
}

async function verifyCustomerPickup(orderId: string) {
  const code = customerCodes.value[orderId] ?? ''
  if (!/^\d{6}$/.test(code) || handoffBusy.value) return
  handoffBusy.value = orderId; error.value = ''
  try {
    await api(`/store/me/orders/${orderId}/handoff/verify`, { method: 'POST', body: JSON.stringify({ code }) })
    delete customerCodes.value[orderId]
    await refresh()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Código inválido ou confirmação indisponível.' }
  finally { handoffBusy.value = null }
}

function actionsFor(o: OrderRow) {
  return (NEXT[o.status] ?? []).filter((a) => {
    if (a.to === 'OUT_FOR_DELIVERY' && (o.fulfillment === 'PICKUP' || Boolean(o.driverId))) return false
    if (a.to === 'DELIVERED' && o.fulfillment === 'DELIVERY') return false
    return true
  })
}

async function setStatus(o: OrderRow, to: OrderStatus) {
  error.value = ''
  try {
    let reason: string | undefined
    if (to === 'CANCELLED') {
      reason = prompt('Motivo do cancelamento:') ?? undefined
      if (!reason) return
    }
    await api(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to, reason }) })
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
  }
}

async function resolveCancel(o: OrderRow, approve: boolean) {
  await api(`/store/me/orders/${o.id}/cancel-request/${approve ? 'approve' : 'deny'}`, { method: 'POST' })
  await refresh()
}

async function requestDriver(o: OrderRow) {
  error.value = ''
  try {
    await api(`/store/me/orders/${o.id}/request-driver`, { method: 'POST' })
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
  }
}

async function requestOwn(o: OrderRow) {
  error.value = ''
  try { await api(`/store/me/orders/${o.id}/request-own`, { method: 'POST' }); await refresh() }
  catch (e) { error.value = e instanceof Error ? e.message : 'Erro' }
}

async function withdrawRequest(o: OrderRow) {
  error.value = ''
  try { await api(`/store/me/orders/${o.id}/request-withdraw`, { method: 'POST' }); await refresh() }
  catch (e) { error.value = e instanceof Error ? e.message : 'Erro' }
}

async function releaseDriver(o: OrderRow) {
  const warning = o.driverArrivedAt
    ? 'O entregador já registrou chegada. Se for freelance, será lançada meia-taxa. Desvincular?'
    : 'Desvincular este entregador e limpar o chamado?'
  if (!confirm(warning)) return
  error.value = ''
  try { await api(`/store/me/orders/${o.id}/release-driver`, { method: 'POST' }); await refresh() }
  catch (e) { error.value = e instanceof Error ? e.message : 'Erro' }
}

async function confirmReturn(o: OrderRow) {
  if (!confirm('Confirmar que os produtos retornaram à loja e liberar o pagamento do entregador?')) return
  error.value = ''
  try { await api(`/store/me/orders/${o.id}/confirm-return`, { method: 'POST' }); await refresh() }
  catch (e) { error.value = e instanceof Error ? e.message : 'Erro' }
}

function returnAge(iso: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60_000))
  return minutes < 60 ? `${minutes}min` : `${Math.floor(minutes / 60)}h ${minutes % 60}min`
}

async function requestSpecific(o: OrderRow, driverUserId: string) {
  if (!driverUserId) return
  error.value = ''
  try {
    await api(`/store/me/orders/${o.id}/request-specific`, {
      method: 'POST', body: JSON.stringify({ driverUserId }),
    })
    await refresh()
  } catch (e) { error.value = e instanceof Error ? e.message : 'Erro' }
}

function canChooseTarget(o: OrderRow) {
  return o.fulfillment === 'DELIVERY' && !o.driverId && !o.batchId
    && o.driverRequestTarget !== 'GENERAL'
    && ['ACCEPTED', 'PREPARING', 'READY', 'AWAITING_DRIVER'].includes(o.status)
}

function requestedName(o: OrderRow) {
  return shifts.value.find((shift) => shift.driverUserId === o.requestedDriverId)?.driverName ?? 'entregador'
}

function eligibleForBatch(o: OrderRow) {
  return o.fulfillment === 'DELIVERY'
    && !o.driverId
    && !o.batchId
    && ['ACCEPTED', 'PREPARING', 'READY'].includes(o.status)
}

function toggleSelect(id: string) {
  const next = new Set(selected.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selected.value = next
}

async function createBatch() {
  error.value = ''
  try {
    await api('/store/me/batches', { method: 'POST', body: JSON.stringify({ orderIds: [...selected.value] }) })
    selected.value = new Set()
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
  }
}

async function broadcastBatch(id: string, target: 'GENERAL' | 'OWN' | 'SPECIFIC', driverUserId?: string) {
  error.value = ''
  try {
    await api(`/store/me/batches/${id}/broadcast`, {
      method: 'POST', body: JSON.stringify({ target, ...(driverUserId ? { driverUserId } : {}) }),
    })
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
  }
}

async function cancelBatch(id: string) {
  error.value = ''
  try {
    await api(`/store/me/batches/${id}`, { method: 'DELETE' })
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
  }
}

async function openDetail(o: OrderRow) {
  await openDetailById(o.id)
}

async function openDetailById(orderId: string) {
  const [nextDetail, incidentResult] = await Promise.all([
    api<Detail>(`/store/me/orders/${orderId}`),
    api<IncidentRead>(`/store/me/orders/${orderId}/incidents`),
  ])
  detail.value = nextDetail
  detailIncidents.value = incidentResult?.incidents ?? []
  await syncIncidentEvidence(detailIncidents.value)
  detailOrderCommands.value = incidentResult?.orderCommands ?? []
  detailRuns.value = incidentResult?.fulfillmentRuns ?? []
  correctionDestination.value = nextDetail.addressText ? 'ORIGINAL_DELIVERY' : 'CUSTOMER_PICKUP'
  correctionQty.value = Object.fromEntries(nextDetail.items.map((item) => [item.id, 0]))
  correctionOptionQty.value = Object.fromEntries(nextDetail.items.flatMap((item) => item.options.map((option) => [option.id, 0])))
  amending.value = false
  amendQty.value = {}
  amendNote.value = ''
}

async function incidentAction(incident: StoreIncident, action: 'REFUND_EXACT' | 'START_CORRECTION' | 'CONTEST' | 'DAMAGE_ACCEPT' | 'DAMAGE_CONTEST' | 'WAIVE_RETURN') {
  if (!detail.value || incidentBusy.value) return
  incidentBusy.value = true; error.value = ''
  try {
    if (action === 'DAMAGE_ACCEPT' || action === 'DAMAGE_CONTEST') {
      await api(`/store/me/orders/${detail.value.id}/incidents/${incident.id}/damage-response`, { method: 'POST', body: JSON.stringify({ accept: action === 'DAMAGE_ACCEPT', requestId: crypto.randomUUID() }) })
    } else if (action === 'WAIVE_RETURN') {
      await api(`/store/me/orders/${detail.value.id}/incidents/${incident.id}/waive-damage-return`, { method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID() }) })
    } else {
      await api(`/store/me/orders/${detail.value.id}/incidents/${incident.id}/respond`, { method: 'POST', body: JSON.stringify({ decision: action, requestId: crypto.randomUUID() }) })
    }
    await openDetail(detail.value)
    await refresh()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível atualizar o incidente.' }
  finally { incidentBusy.value = false }
}

async function createCorrection(incident: StoreIncident) {
  if (!detail.value || incidentBusy.value) return
  const destinationAddressId = correctionDestination.value === 'PROPOSED_DELIVERY'
    ? incident.correctionAddress?.id
    : undefined
  if (correctionDestination.value === 'PROPOSED_DELIVERY' && !destinationAddressId) {
    error.value = 'O endereço alternativo não está mais disponível.'
    return
  }
  const manifest = detail.value.items.flatMap((item) => {
    const quantity = Math.min(item.quantity, Math.max(0, Math.trunc(correctionQty.value[item.id] ?? 0)))
    if (quantity > 0) return [{ orderItemId: item.id, quantity }]
    return item.options.flatMap((option) => {
      const optionQuantity = Math.min(item.quantity, Math.max(0, Math.trunc(correctionOptionQty.value[option.id] ?? 0)))
      return optionQuantity > 0 ? [{ orderItemId: item.id, orderItemOptionId: option.id, quantity: optionQuantity }] : []
    })
  })
  if (manifest.length === 0) { error.value = 'Selecione ao menos um item para a correção.'; return }
  const requestedDriverId = correctionDispatchTarget.value === 'SPECIFIC' ? (prompt('UUID do entregador específico:') ?? '').trim() : ''
  if (correctionDispatchTarget.value === 'SPECIFIC' && !requestedDriverId) return
  incidentBusy.value = true
  try {
    await api(`/store/me/orders/${detail.value.id}/incidents/${incident.id}/correction-runs`, {
      method: 'POST', body: JSON.stringify({
        pickupMode: correctionDestination.value === 'CUSTOMER_PICKUP' ? 'CUSTOMER_PICKUP' : 'STORE_PICKUP',
        ...(destinationAddressId ? { destinationAddressId } : {}),
        dispatchTarget: correctionDispatchTarget.value,
        ...(requestedDriverId ? { requestedDriverId } : {}),
        manifest,
        requestId: crypto.randomUUID(),
      }),
    })
    await openDetail(detail.value); await refresh()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível criar a reentrega.' }
  finally { incidentBusy.value = false }
}

async function reportNoShow() {
  if (!detail.value || incidentBusy.value) return
  incidentBusy.value = true
  try { await api(`/store/me/orders/${detail.value.id}/driver-no-show`, { method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID() }) }); await openDetail(detail.value); await refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível registrar ausência.' }
  finally { incidentBusy.value = false }
}

async function retargetRescue(incident: StoreIncident, dispatchTarget: 'GENERAL' | 'OWN' | 'SPECIFIC') {
  if (!detail.value || incidentBusy.value) return
  const requestedDriverId = dispatchTarget === 'SPECIFIC' ? (prompt('UUID do entregador específico:') ?? '').trim() : ''
  if (dispatchTarget === 'SPECIFIC' && !requestedDriverId) return
  incidentBusy.value = true
  try { await api(`/store/me/orders/${detail.value.id}/incidents/${incident.id}/rescue-retarget`, { method: 'POST', body: JSON.stringify({ dispatchTarget, ...(requestedDriverId ? { requestedDriverId } : {}), requestId: crypto.randomUUID() }) }); await openDetail(detail.value) }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível redirecionar o resgate.' }
  finally { incidentBusy.value = false }
}

async function proactiveCorrection() {
  if (!detail.value || incidentBusy.value) return
  const manifest = detail.value.items.flatMap((item) => {
    const quantity = Math.min(item.quantity, Math.max(0, Math.trunc(correctionQty.value[item.id] ?? 0)))
    if (quantity > 0) return [{ orderItemId: item.id, quantity }]
    return item.options.flatMap((option) => {
      const optionQuantity = Math.min(item.quantity, Math.max(0, Math.trunc(correctionOptionQty.value[option.id] ?? 0)))
      return optionQuantity > 0 ? [{ orderItemId: item.id, orderItemOptionId: option.id, quantity: optionQuantity }] : []
    })
  })
  if (manifest.length === 0) { error.value = 'Selecione ao menos um item para a correção.'; return }
  const requestedDriverId = correctionDispatchTarget.value === 'SPECIFIC' ? (prompt('UUID do entregador específico:') ?? '').trim() : ''
  if (correctionDispatchTarget.value === 'SPECIFIC' && !requestedDriverId) return
  incidentBusy.value = true
  try {
    await api(`/store/me/orders/${detail.value.id}/proactive-correction`, {
      method: 'POST', body: JSON.stringify({
        type: 'ITEM_MISSING', pickupMode: correctionDestination.value === 'CUSTOMER_PICKUP' ? 'CUSTOMER_PICKUP' : 'STORE_PICKUP',
        dispatchTarget: correctionDispatchTarget.value,
        ...(requestedDriverId ? { requestedDriverId } : {}), manifest,
        requestId: crypto.randomUUID(),
      }),
    })
    await openDetail(detail.value); await refresh()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível criar a correção proativa.' }
  finally { incidentBusy.value = false }
}

async function loadCorrectionPickupProof(run: StoreFulfillmentRun) {
  incidentBusy.value = true; error.value = ''
  try {
    pickupProofs.value[run.runId] = await api<PickupProof>(
      `/store/me/correction-runs/${run.runId}/pickup-proof`,
      { method: 'POST', body: '{}' },
    )
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível confirmar a coleta.' }
  finally { incidentBusy.value = false }
}

async function confirmCorrectionPickup(run: StoreFulfillmentRun, method: 'CLICK' | 'QR_FALLBACK') {
  incidentBusy.value = true; error.value = ''
  try {
    await api(`/store/me/correction-runs/${run.runId}/pickup-confirm`, {
      method: 'POST',
      body: JSON.stringify({ method }),
    })
    delete pickupProofs.value[run.runId]
    if (detail.value) await openDetail(detail.value)
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível confirmar a coleta.' }
  finally { incidentBusy.value = false }
}

async function completeCorrectionCustomerPickup(run: StoreFulfillmentRun) {
  const code = (prompt('Código de entrega do cliente (6 dígitos):') ?? '').trim()
  if (!/^\d{6}$/.test(code)) return
  incidentBusy.value = true; error.value = ''
  try {
    await api(`/store/me/correction-runs/${run.runId}/complete-customer-pickup`, { method: 'POST', body: JSON.stringify({ code, requestId: crypto.randomUUID() }) })
    if (detail.value) await openDetail(detail.value)
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível concluir a retirada.' }
  finally { incidentBusy.value = false }
}

function printOrder() {
  window.print()
}

function startAmend() {
  if (!detail.value) return
  amendQty.value = Object.fromEntries(detail.value.items.map((i) => [i.id, i.quantity]))
  amendNote.value = ''
  amending.value = true
}

function setAmendQty(itemId: string, max: number, value: string) {
  const n = Number(value)
  amendQty.value[itemId] = Number.isFinite(n) ? Math.min(max, Math.max(0, Math.trunc(n))) : max
}

async function submitAmend() {
  if (!detail.value) return
  error.value = ''
  const items = detail.value.items
    .filter((i) => (amendQty.value[i.id] ?? i.quantity) < i.quantity)
    .map((i) => ({ orderItemId: i.id, newQuantity: amendQty.value[i.id] ?? i.quantity }))
  if (items.length === 0) {
    error.value = 'Reduza a quantidade de pelo menos um item'
    return
  }
  try {
    await api(`/store/me/orders/${detail.value.id}/amendments`, {
      method: 'POST',
      body: JSON.stringify({ note: amendNote.value || undefined, items }),
    })
    amending.value = false
    await openDetail(detail.value)
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
  }
}

async function withdrawAmend() {
  if (!detail.value) return
  error.value = ''
  try {
    await api(`/store/me/orders/${detail.value.id}/amendments/current`, { method: 'DELETE' })
    await openDetail(detail.value)
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
  }
}

function paymentLabel(o: { paymentMethod: PaymentMethod; changeForCents: number | null }) {
  if (o.paymentMethod === 'CASH') return `Dinheiro${o.changeForCents ? ` (troco p/ ${formatBRL(o.changeForCents)})` : ''}`
  if (o.paymentMethod === 'PIX_ONLINE' || o.paymentMethod === 'CARD_ONLINE') return `✅ ${PAYMENT_METHOD_LABELS[o.paymentMethod]}`
  return PAYMENT_METHOD_LABELS[o.paymentMethod]
}

const wa = (phone: string | null) => (phone ? `https://wa.me/55${phone}` : null)
const dt = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
const groups = computed(() => {
  const g: Record<string, OrderRow[]> = {}
  for (const o of active.value) (g[o.status] ??= []).push(o)
  return g
})
const pendingReturns = computed(() => returnRows.value)
const doneHistory = computed(() => done.value.filter((o) => !pendingReturns.value.some((pending) => pending.id === o.id)))
</script>

<template>
  <main class="mx-auto max-w-3xl p-4 print:hidden">
    <h1 class="text-xl font-bold">Pedidos</h1>
    <p v-if="error" class="text-sm text-red-600">{{ error }}</p>

    <section v-if="incidentInbox.length" class="mt-4 rounded border border-purple-400 bg-purple-50 p-3" aria-live="polite">
      <h2 class="font-semibold">⚠️ Incidentes ativos ({{ incidentInbox.length }})</h2>
      <ul class="mt-2 space-y-2">
        <li v-for="incident in incidentInbox" :key="incident.id" class="rounded border bg-white p-2 text-sm">
          <div class="flex items-center justify-between gap-2">
            <span>
              <strong>{{ incident.type }}</strong> · {{ incident.state }}
              <span v-if="incident.customerName" class="block text-xs text-gray-600">Pedido de {{ incident.customerName }}</span>
            </span>
            <button class="rounded border px-2 py-1 underline" @click="openDetailById(incident.orderId)">Ver pedido</button>
          </div>
          <p v-if="incident.claimComponents?.length" class="mt-1 text-xs text-gray-700">
            Itens apontados: {{ incident.claimComponents.map((component) => `${component.quantity}× ${component.optionLabel ? `${component.itemName} — ${component.optionLabel}` : component.itemName}`).join(', ') }}
          </p>
          <p v-if="incident.preference" class="mt-1 text-xs text-gray-600">Preferência do cliente: {{ incident.preference === 'REDELIVERY' ? 'reentrega' : 'reembolso' }}</p>
          <p v-if="incident.currentDeadlineAt" class="mt-1 text-xs text-gray-500">Prazo de resposta: {{ new Date(incident.currentDeadlineAt).toLocaleString('pt-BR') }}</p>
        </li>
      </ul>
    </section>

    <section v-if="pendingReturns.length" class="mt-4 rounded border border-yellow-500 bg-yellow-50 p-3">
      <h2 class="font-semibold">📦 Devoluções pendentes ({{ pendingReturns.length }})</h2>
      <ul class="mt-2 space-y-2">
        <li v-for="o in pendingReturns" :key="o.id" class="rounded border border-yellow-300 bg-white p-3 text-sm">
          <div class="flex justify-between gap-3">
            <span><strong>{{ o.customerName }}</strong><small class="block text-yellow-800">Pendente há {{ returnAge(o.returnPendingAt!) }}</small></span>
            <strong>{{ formatBRL(o.totalCents) }}</strong>
          </div>
          <p v-if="o.driverReturnedAt" class="mt-2 rounded bg-blue-50 p-2 text-xs text-blue-800">✓ O entregador declarou que devolveu na loja.</p>
          <p v-else class="mt-2 text-xs text-gray-600">Aguardando o entregador devolver os produtos.</p>
          <div v-if="o.returnEvidence?.length" class="mt-2 flex gap-2">
            <template v-for="evidence in o.returnEvidence" :key="evidence.id">
              <img v-if="evidenceUrls[evidence.id]" :src="evidenceUrls[evidence.id]" alt="Comprovante da devolução" class="h-20 w-20 rounded border object-cover" />
              <span v-else class="flex h-20 w-20 items-center justify-center rounded border bg-gray-100 text-center text-[10px] text-gray-500">Comprovante indisponível</span>
            </template>
          </div>
          <button class="mt-2 rounded bg-black px-3 py-2 text-white" @click="confirmReturn(o)">Confirmar devolução</button>
          <RouterLink :to="`/loja/pedidos/${o.id}/conversas`" class="ml-2 underline">Conversas<span v-if="o.conversationUnreadCount"> ({{ o.conversationUnreadCount }})</span></RouterLink>
        </li>
      </ul>
    </section>

    <section class="mt-4 rounded border border-dashed p-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="font-semibold">Pacote de entregas</h2>
          <p class="text-xs text-gray-500">Uma coleta para vários pedidos da mesma loja.</p>
        </div>
        <button
          :disabled="selected.size < 2"
          class="rounded bg-black px-3 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-40"
          @click="createBatch"
        >Criar pacote ({{ selected.size }})</button>
      </div>
      <ul v-if="batches.length" class="mt-3 space-y-2 text-sm">
        <li v-for="batch in batches" :key="batch.id" class="space-y-2 rounded bg-gray-50 p-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
          <span>📦 {{ batch.count }} entregas · {{ formatBRL(batch.feeTotalCents) }} · {{ BATCH_STATUS_LABELS[batch.status] }}<span v-if="batch.refusedAt" class="ml-2 text-red-600">❌ recusado — escolha outro destino</span></span>
          <span class="flex flex-wrap gap-2">
            <template v-if="batch.status === 'OPEN' || (batch.status === 'PENDING' && batch.target !== 'GENERAL')">
              <button class="rounded border px-2 py-1" @click="broadcastBatch(batch.id, 'GENERAL')">Pool geral</button>
              <button class="rounded border border-blue-500 px-2 py-1 text-blue-700" @click="broadcastBatch(batch.id, 'OWN')">Meus entregadores</button>
              <select v-if="shifts.length" class="rounded border px-2 py-1" value="" @change="broadcastBatch(batch.id, 'SPECIFIC', ($event.target as HTMLSelectElement).value)">
                <option value="" disabled>Entregador específico…</option><option v-for="shift in shifts" :key="shift.id" :value="shift.driverUserId">{{ shift.driverName }}</option>
              </select>
            </template>
            <button
              v-if="batch.status === 'OPEN' || batch.status === 'PENDING'"
              class="rounded border border-red-400 px-2 py-1 text-red-600"
              @click="cancelBatch(batch.id)"
            >Cancelar</button>
          </span>
          </div>
          <div v-if="batch.status === 'ACCEPTED'" class="rounded border bg-white p-2">
            <button v-if="!pickupProofs[batch.id]" type="button" :disabled="handoffBusy === batch.id" class="rounded border px-2 py-1" @click="loadPickupProof('batches', batch.id)">Abrir confirmação da coleta do pacote</button>
            <template v-else>
              <p class="text-sm">PIN do pacote: <strong class="font-mono text-xl tracking-widest">{{ pickupProofs[batch.id]!.pin }}</strong></p>
              <PickupQrProof v-if="pickupProofs[batch.id]!.mode === 'QR' && pickupProofs[batch.id]!.qrToken" :token="pickupProofs[batch.id]!.qrToken!" :expires-at="pickupProofs[batch.id]!.qrExpiresAt" />
              <button v-if="pickupProofs[batch.id]!.mode === 'CLICK'" class="rounded bg-black px-2 py-1 text-white" @click="confirmPickup('batches', batch.id, 'CLICK')">Confirmar coleta do pacote</button>
              <div v-else-if="pickupProofs[batch.id]!.mode === 'QR'" class="flex gap-2">
                <button class="rounded border px-2 py-1" @click="loadPickupProof('batches', batch.id)">Renovar QR</button>
                <button class="rounded border px-2 py-1" @click="confirmPickup('batches', batch.id, 'QR_FALLBACK')">Confirmar manualmente</button>
              </div>
            </template>
          </div>
        </li>
      </ul>
    </section>

    <section v-for="(list, status) in groups" :key="status" class="mt-4">
      <h2 class="font-semibold">{{ ORDER_STATUS_LABELS[status as OrderStatus] }} ({{ list.length }})</h2>
      <ul class="mt-1 space-y-2">
        <li v-for="o in list" :key="o.id" class="rounded border p-3" :class="o.status === 'PENDING' && 'border-yellow-500 bg-yellow-50'">
          <div class="flex items-center justify-between text-sm">
            <span>
              <strong>{{ o.customerName }}</strong>
              <span v-if="o.isFirstOrder" class="ml-1 rounded bg-blue-100 px-1 text-xs">🆕 1º pedido</span>
              <a v-if="wa(o.customerPhone)" :href="wa(o.customerPhone)!" target="_blank" class="ml-2 underline">WhatsApp</a>
              <span class="block text-xs text-gray-500">
                {{ dt(o.createdAt) }} · {{ o.fulfillment === 'PICKUP' ? 'Retirada' : 'Entrega' }} ·
                {{ paymentLabel(o) }}
              </span>
              <span v-if="o.addressText" class="block text-xs text-gray-500">{{ o.addressText }}</span>
              <span v-if="o.note" class="block text-xs italic">Obs: {{ o.note }}</span>
            </span>
            <span class="font-semibold">{{ formatBRL(o.totalCents) }}</span>
          </div>
          <label v-if="eligibleForBatch(o)" class="mt-2 flex cursor-pointer items-center gap-2 text-sm">
            <input :checked="selected.has(o.id)" type="checkbox" @change="toggleSelect(o.id)" />
            Incluir no pacote
          </label>
          <p v-if="o.cancelRequestedAt" class="mt-1 rounded bg-yellow-100 p-1 text-xs">
            Cliente pediu cancelamento{{ o.cancelRequestNote ? `: "${o.cancelRequestNote}"` : '' }}
            <button class="ml-2 underline" @click="resolveCancel(o, true)">Aprovar</button>
            <button class="ml-2 underline" @click="resolveCancel(o, false)">Negar</button>
          </p>
          <div class="mt-2 flex flex-wrap gap-2 text-sm">
            <button v-for="a in actionsFor(o)" :key="a.to" class="rounded bg-black px-2 py-1 text-white" @click="setStatus(o, a.to)">
              {{ a.label }}
            </button>
            <span v-if="o.driverRequestRefusedAt" class="rounded bg-red-100 px-2 py-1 text-xs text-red-700">❌ {{ requestedName(o) }} recusou — escolha outro destino</span>
            <span v-else-if="!o.driverId && o.driverRequestTarget === 'SPECIFIC'" class="rounded bg-blue-100 px-2 py-1 text-xs">aguardando {{ requestedName(o) }}…</span>
            <span v-else-if="!o.driverId && o.driverRequestTarget === 'OWN'" class="rounded bg-blue-100 px-2 py-1 text-xs">aguardando entregador próprio…</span>
            <span v-else-if="!o.driverId && o.driverRequestTarget === 'GENERAL'" class="rounded bg-blue-100 px-2 py-1 text-xs">aguardando pool geral…</span>
            <button
              v-if="!o.driverId && o.driverRequestedAt"
              class="rounded border border-red-400 px-2 py-1 text-red-600"
              @click="withdrawRequest(o)"
            >Cancelar chamado</button>
            <template v-if="canChooseTarget(o)">
              <button class="rounded border px-2 py-1" @click="requestDriver(o)">🛵 Pool geral</button>
              <button class="rounded border border-blue-500 px-2 py-1 text-blue-700" @click="requestOwn(o)">🏪 Meus entregadores</button>
              <select v-if="shifts.length" class="rounded border px-2 py-1" value="" @change="requestSpecific(o, ($event.target as HTMLSelectElement).value)">
                <option value="" disabled>Enviar para…</option><option v-for="shift in shifts" :key="shift.id" :value="shift.driverUserId">{{ shift.driverName }}</option>
              </select>
            </template>
            <span v-if="o.driverId && o.status === 'OUT_FOR_DELIVERY'" class="rounded bg-green-100 px-2 py-1 text-xs">
              entregue ao entregador
            </span>
            <span v-else-if="o.driverId" class="rounded bg-green-100 px-2 py-1 text-xs">entregador a caminho</span>
            <span v-if="o.driverArrivedAt" class="rounded bg-blue-100 px-2 py-1 text-xs">📍 entregador chegou</span>
            <button
              v-if="o.driverId && !o.batchId && ['ACCEPTED', 'PREPARING', 'READY', 'AWAITING_DRIVER'].includes(o.status)"
              class="rounded border border-red-400 px-2 py-1 text-red-600"
              @click="releaseDriver(o)"
            >Desvincular entregador</button>
            <button class="rounded border px-2 py-1" @click="openDetail(o)">Detalhes</button>
            <RouterLink :to="`/loja/pedidos/${o.id}/conversas`" class="rounded border px-2 py-1 underline">
              Conversas<span v-if="o.conversationUnreadCount"> ({{ o.conversationUnreadCount }})</span>
            </RouterLink>
            <button
              v-if="!['DELIVERED', 'CANCELLED', 'DELIVERY_FAILED', 'NOT_FULFILLED'].includes(o.status)"
              class="rounded border border-red-400 px-2 py-1 text-red-600"
              @click="setStatus(o, 'CANCELLED')"
            >
              Cancelar
            </button>
          </div>
          <div v-if="o.fulfillment === 'PICKUP' && o.status === 'READY'" class="mt-2 flex gap-2 rounded border bg-gray-50 p-2">
            <input v-model="customerCodes[o.id]" inputmode="numeric" maxlength="6" pattern="[0-9]{6}" aria-label="Código de retirada do cliente" placeholder="Código de 6 dígitos" class="min-w-0 flex-1 rounded border p-2" />
            <button :disabled="!/^[0-9]{6}$/.test(customerCodes[o.id] ?? '') || handoffBusy === o.id" class="rounded bg-black px-3 text-white disabled:opacity-40" @click="verifyCustomerPickup(o.id)">Confirmar retirada</button>
          </div>
          <div v-if="o.fulfillment === 'DELIVERY' && o.driverId && !o.batchId && ['READY', 'AWAITING_DRIVER'].includes(o.status)" class="mt-2 rounded border bg-gray-50 p-2">
            <button v-if="!pickupProofs[o.id]" type="button" :disabled="handoffBusy === o.id" class="rounded border px-2 py-1" @click="loadPickupProof('orders', o.id)">Abrir confirmação da coleta</button>
            <template v-else>
              <p>PIN informado pelo entregador: <strong class="font-mono text-xl tracking-widest">{{ pickupProofs[o.id]!.pin }}</strong></p>
              <PickupQrProof v-if="pickupProofs[o.id]!.mode === 'QR' && pickupProofs[o.id]!.qrToken" :token="pickupProofs[o.id]!.qrToken!" :expires-at="pickupProofs[o.id]!.qrExpiresAt" />
              <button v-if="pickupProofs[o.id]!.mode === 'CLICK'" class="rounded bg-black px-2 py-1 text-white" @click="confirmPickup('orders', o.id, 'CLICK')">Confirmar coleta</button>
              <div v-else-if="pickupProofs[o.id]!.mode === 'QR'" class="flex gap-2">
                <button class="rounded border px-2 py-1" @click="loadPickupProof('orders', o.id)">Renovar QR</button>
                <button class="rounded border px-2 py-1" @click="confirmPickup('orders', o.id, 'QR_FALLBACK')">Confirmar coleta manualmente</button>
              </div>
              <p v-else class="text-sm text-gray-600">Este pedido não exige ação da loja.</p>
            </template>
          </div>
        </li>
      </ul>
    </section>
    <p v-if="active.length === 0" class="mt-4 text-gray-500">Nenhum pedido ativo.</p>

    <details class="mt-6" @toggle="onHistoryToggle">
      <summary class="cursor-pointer font-semibold">Concluídos/cancelados recentes ({{ doneHistory.length }})</summary>
      <ul class="mt-2 space-y-1 text-sm">
        <li v-for="o in doneHistory" :key="o.id" class="flex justify-between gap-2 rounded border p-2">
          <span>{{ o.customerName }} · {{ ORDER_STATUS_LABELS[o.status] }}<span v-if="o.returnedAt" class="block text-xs text-green-700">Devolução confirmada</span></span>
          <RouterLink :to="`/loja/pedidos/${o.id}/conversas`" class="underline">Conversas<span v-if="o.conversationUnreadCount"> ({{ o.conversationUnreadCount }})</span></RouterLink>
          <span>{{ formatBRL(o.totalCents) }}</span>
        </li>
      </ul>
    </details>
  </main>

  <div v-if="detail" class="fixed inset-0 z-10 flex items-center justify-center bg-black/40 print:static print:bg-transparent" @click.self="detail = null">
    <div class="max-h-[85vh] w-full max-w-md overflow-y-auto rounded bg-white p-4 print:max-h-none print:shadow-none">
      <h2 class="text-lg font-bold">Pedido — {{ detail.customerName }}</h2>
      <p class="text-sm text-gray-600">
        {{ detail.fulfillment === 'PICKUP' ? 'Retirada' : `Entrega: ${detail.addressText}` }} ·
        {{ paymentLabel(detail) }}
      </p>
      <p v-if="detail.taxId" class="text-sm text-gray-600">CPF/CNPJ na nota: {{ detail.taxId }}</p>
      <p v-if="detail.driverName" class="text-sm text-gray-600">
        Entregador: {{ detail.driverName }}
        <a v-if="detail.driverPhone" :href="`https://wa.me/55${detail.driverPhone}`" target="_blank" class="underline">WhatsApp</a>
      </p>
      <ul class="mt-2 space-y-1 text-sm">
        <li v-for="i in detail.items" :key="i.id">
          {{ i.quantity }}× {{ i.nameSnapshot }}
          <span class="text-gray-500">{{ i.options.map((x) => x.label).join(', ') }}</span>
          <em v-if="i.note" class="block text-xs">Obs: {{ i.note }}</em>
          <span class="float-right">{{ formatBRL(i.totalCents) }}</span>
        </li>
      </ul>
      <div v-if="detail.amendment" class="mt-2 rounded bg-yellow-50 p-2 text-sm">
        <p class="font-medium">Alteração aguardando o cliente</p>
        <p v-for="i in detail.amendment.items" :key="`${detail.amendment.id}-${i.nameSnapshot}`" class="text-xs">
          {{ i.nameSnapshot }}: {{ i.oldQuantity }}× → {{ i.newQuantity }}×
        </p>
        <p class="text-xs">Novo total {{ formatBRL(detail.amendment.newTotalCents) }}</p>
        <button class="mt-1 underline" @click="withdrawAmend">Retirar proposta</button>
      </div>
      <button
        v-else-if="['ACCEPTED', 'PREPARING'].includes(detail.status)"
        class="mt-2 rounded border px-2 py-1 text-sm"
        @click="startAmend"
      >
        Propor alteração (item em falta)
      </button>

      <div v-if="amending" class="mt-2 space-y-2 rounded border p-2">
        <p class="text-sm font-semibold">Reduza as quantidades (0 = remover):</p>
        <div v-for="i in detail.items" :key="i.id" class="flex items-center gap-2 text-sm">
          <span class="flex-1">{{ i.nameSnapshot }} (atual: {{ i.quantity }})</span>
          <input
            type="number"
            :max="i.quantity"
            min="0"
            :value="amendQty[i.id]"
            class="w-16 rounded border p-1"
            @input="setAmendQty(i.id, i.quantity, ($event.target as HTMLInputElement).value)"
          />
        </div>
        <input v-model="amendNote" placeholder="Motivo (ex.: acabou o catupiry)" class="w-full rounded border p-2 text-sm" />
        <div class="flex gap-2">
          <button class="flex-1 rounded border p-1 text-sm" @click="amending = false">Voltar</button>
          <button class="flex-1 rounded bg-black p-1 text-sm text-white" @click="submitAmend">Enviar ao cliente</button>
        </div>
      </div>
      <section class="mt-3 space-y-2 rounded border border-purple-300 bg-purple-50 p-2" aria-live="polite">
        <div class="flex items-center justify-between"><h3 class="font-semibold">Incidentes e correções</h3><div class="flex gap-2"><button v-if="detailOrderCommands.includes('PROACTIVE_CORRECTION')" class="rounded border px-2 py-1 text-xs" :disabled="incidentBusy" @click="proactiveCorrection">Corrigir item proativamente</button><button v-if="detailOrderCommands.includes('REPORT_DRIVER_NO_SHOW')" class="rounded border px-2 py-1 text-xs" :disabled="incidentBusy" @click="reportNoShow">Entregador não apareceu</button></div></div>
        <div v-if="detailOrderCommands.includes('PROACTIVE_CORRECTION')" class="space-y-2 rounded bg-white p-2 text-sm">
          <label class="block text-xs">Destino da correção
            <select v-model="correctionDestination" class="mt-1 w-full rounded border p-1">
              <option v-if="detail.addressText" value="ORIGINAL_DELIVERY">Entregar no endereço original</option>
              <option value="CUSTOMER_PICKUP">Cliente retira na loja</option>
            </select>
          </label>
          <label class="block text-xs">Forma de despacho<select v-model="correctionDispatchTarget" class="mt-1 w-full rounded border p-1"><option value="GENERAL">Pool geral</option><option value="OWN">Turno/loja</option><option value="SPECIFIC">Entregador específico</option></select></label>
          <fieldset class="rounded border p-2"><legend class="text-xs">Itens da correção proativa</legend><div v-for="item in detail.items" :key="item.id" class="mt-2 rounded border p-2"><label class="flex items-center justify-between gap-2 text-xs"><span>{{ item.nameSnapshot }} inteiro (máx. {{ item.quantity }})</span><input v-model.number="correctionQty[item.id]" type="number" min="0" :max="item.quantity" class="w-16 rounded border p-1" /></label><label v-for="option in item.options" :key="option.id" class="mt-1 flex items-center justify-between gap-2 pl-3 text-xs"><span>Somente {{ option.label }} (máx. {{ item.quantity }})</span><input v-model.number="correctionOptionQty[option.id]" type="number" min="0" :max="item.quantity" :disabled="(correctionQty[item.id] ?? 0) > 0" class="w-16 rounded border p-1 disabled:opacity-40" /></label></div></fieldset>
        </div>
        <p v-if="detailIncidents.length === 0" class="text-xs text-gray-500">Nenhum incidente neste pedido.</p>
        <div v-for="incident in detailIncidents" :key="incident.id" class="space-y-2 rounded bg-white p-2 text-sm">
          <p><strong>{{ incident.type }}</strong> · {{ incident.outcome ?? incident.state }}</p>
          <p v-if="incident.preference" class="text-xs text-gray-600">Preferência do cliente: {{ incident.preference === 'REDELIVERY' ? 'reentrega' : 'reembolso' }}</p>
          <p v-if="incident.claimComponents?.length" class="text-xs text-gray-700">
            Itens apontados: {{ incident.claimComponents.map((component) => `${component.quantity}× ${component.optionLabel ? `${component.itemName} — ${component.optionLabel}` : component.itemName}`).join(', ') }}
          </p>
          <p v-if="incident.currentDeadlineAt" class="text-xs text-gray-500">Prazo: {{ new Date(incident.currentDeadlineAt).toLocaleString('pt-BR') }}</p>
          <div v-if="incident.evidence?.length" class="flex flex-wrap gap-2" aria-label="Evidências privadas da ocorrência">
            <a v-for="evidence in incident.evidence" :key="evidence.id" :href="incidentEvidenceUrls[evidence.id]" target="_blank" rel="noopener" class="rounded border p-1 text-xs">
              <img v-if="incidentEvidenceUrls[evidence.id]" :src="incidentEvidenceUrls[evidence.id]" alt="Evidência privada da ocorrência" class="h-20 w-20 object-cover" />
              <span v-else>Carregando evidência…</span>
            </a>
          </div>
          <div v-if="incident.permittedCommands.includes('DAMAGE_ACCEPT')" class="flex gap-2"><button class="rounded border px-2 py-1" :disabled="incidentBusy" @click="incidentAction(incident, 'DAMAGE_ACCEPT')">Aceitar avaria</button><button class="rounded border px-2 py-1" :disabled="incidentBusy" @click="incidentAction(incident, 'DAMAGE_CONTEST')">Contestar</button></div>
          <div v-else-if="incident.permittedCommands.includes('REFUND_EXACT')" class="flex flex-wrap gap-2"><button class="rounded border px-2 py-1" :disabled="incidentBusy" @click="incidentAction(incident, 'REFUND_EXACT')">Reembolso exato</button><button class="rounded border px-2 py-1" :disabled="incidentBusy" @click="incidentAction(incident, 'START_CORRECTION')">Reentrega</button><button class="rounded border px-2 py-1" :disabled="incidentBusy" @click="incidentAction(incident, 'CONTEST')">Contestar</button></div>
          <div v-if="incident.permittedCommands.includes('CREATE_CORRECTION_RUN')" class="space-y-2">
            <label class="block text-xs">Destino da correção
              <select v-model="correctionDestination" data-testid="correction-destination" class="mt-1 w-full rounded border p-1">
                <option v-if="detail.addressText" value="ORIGINAL_DELIVERY">Entregar no endereço original</option>
                <option v-if="incident.correctionAddress" value="PROPOSED_DELIVERY">Entregar no endereço proposto: {{ incident.correctionAddress.label ? `${incident.correctionAddress.label} — ` : '' }}{{ incident.correctionAddress.addressText }}</option>
                <option value="CUSTOMER_PICKUP">Cliente retira na loja</option>
              </select>
            </label>
            <label class="block text-xs">Forma de despacho<select v-model="correctionDispatchTarget" class="mt-1 w-full rounded border p-1"><option value="GENERAL">Pool geral</option><option value="OWN">Turno/loja</option><option value="SPECIFIC">Entregador específico</option></select></label>
            <fieldset class="rounded border p-2"><legend class="text-xs">Itens da correção</legend><div v-for="item in detail.items" :key="item.id" class="mt-2 rounded border p-2"><label class="flex items-center justify-between gap-2 text-xs"><span>{{ item.nameSnapshot }} inteiro (máx. {{ item.quantity }})</span><input v-model.number="correctionQty[item.id]" type="number" min="0" :max="item.quantity" class="w-16 rounded border p-1" /></label><label v-for="option in item.options" :key="option.id" class="mt-1 flex items-center justify-between gap-2 pl-3 text-xs"><span>Somente {{ option.label }} (máx. {{ item.quantity }})</span><input v-model.number="correctionOptionQty[option.id]" type="number" min="0" :max="item.quantity" :disabled="(correctionQty[item.id] ?? 0) > 0" class="w-16 rounded border p-1 disabled:opacity-40" /></label></div></fieldset>
            <div class="flex flex-wrap gap-2"><button data-testid="create-correction-run" class="rounded border px-2 py-1" :disabled="incidentBusy" @click="createCorrection(incident)">Criar reentrega do pedido</button><button v-if="incident.permittedCommands.includes('WAIVE_RETURN')" class="rounded border px-2 py-1" :disabled="incidentBusy" @click="incidentAction(incident, 'WAIVE_RETURN')">Dispensar devolução dos restos</button></div>
          </div>
          <div v-if="incident.permittedCommands.includes('RETARGET_RESCUE')" class="flex flex-wrap gap-2"><button class="rounded border px-2 py-1" @click="retargetRescue(incident, 'GENERAL')">Resgate no pool</button><button class="rounded border px-2 py-1" @click="retargetRescue(incident, 'OWN')">Entregador em turno</button><button class="rounded border px-2 py-1" @click="retargetRescue(incident, 'SPECIFIC')">Entregador específico</button></div>
        </div>
        <div v-for="run in detailRuns" :key="run.runId" class="rounded border bg-white p-2 text-sm">
          <p><strong>{{ run.resourceKind === 'CORRECTION_RUN' ? 'Correção' : 'Resgate' }}</strong> · {{ run.status }} · {{ formatBRL(run.payCents) }}</p>
          <p v-if="run.items.length" class="text-xs text-gray-500">{{ run.items.map((item) => `${item.quantity}× ${item.name}`).join(', ') }}</p>
          <div v-if="run.resourceKind === 'CORRECTION_RUN' && run.pickupMode === 'STORE_PICKUP' && run.status === 'ARRIVED_STORE'" class="mt-2 space-y-2">
            <button v-if="!pickupProofs[run.runId]" class="rounded border px-2 py-1" :disabled="incidentBusy" @click="loadCorrectionPickupProof(run)">Abrir confirmação da coleta</button>
            <template v-else>
              <p>PIN informado pelo entregador: <strong class="font-mono text-xl tracking-widest">{{ pickupProofs[run.runId]!.pin }}</strong></p>
              <PickupQrProof v-if="pickupProofs[run.runId]!.mode === 'QR' && pickupProofs[run.runId]!.qrToken" :token="pickupProofs[run.runId]!.qrToken!" :expires-at="pickupProofs[run.runId]!.qrExpiresAt" />
              <button v-if="pickupProofs[run.runId]!.mode === 'CLICK'" class="rounded bg-black px-2 py-1 text-white" @click="confirmCorrectionPickup(run, 'CLICK')">Confirmar coleta da reentrega</button>
              <div v-else-if="pickupProofs[run.runId]!.mode === 'QR'" class="flex gap-2">
                <button class="rounded border px-2 py-1" @click="loadCorrectionPickupProof(run)">Renovar QR</button>
                <button class="rounded border border-red-400 px-2 py-1 text-red-700" @click="confirmCorrectionPickup(run, 'QR_FALLBACK')">QR indisponível — confirmar manualmente</button>
              </div>
              <p v-else class="text-xs text-gray-500">A coleta será confirmada pelo entregador.</p>
            </template>
          </div>
          <button v-if="run.resourceKind === 'CORRECTION_RUN' && run.pickupMode === 'CUSTOMER_PICKUP' && run.status === 'PENDING'" class="mt-1 rounded border px-2 py-1" :disabled="incidentBusy" @click="completeCorrectionCustomerPickup(run)">Confirmar retirada pelo cliente</button>
        </div>
      </section>
      <hr class="my-2" />
      <p class="flex justify-between text-sm"><span>Subtotal</span><span>{{ formatBRL(detail.subtotalCents) }}</span></p>
      <p v-if="detail.deliveryFeeCents != null" class="flex justify-between text-sm"><span>Entrega</span><span>{{ formatBRL(detail.deliveryFeeCents) }}</span></p>
      <p class="flex justify-between font-bold"><span>Total</span><span>{{ formatBRL(detail.totalCents) }}</span></p>
      <div class="mt-3 flex gap-2 print:hidden">
        <button class="flex-1 rounded border p-2" @click="printOrder">Imprimir</button>
        <button class="flex-1 rounded bg-black p-2 text-white" @click="detail = null">Fechar</button>
      </div>
    </div>
  </div>
</template>
