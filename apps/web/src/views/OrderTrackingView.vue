<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import {
  createAdaptiveRefresh,
  operationalPollingEnabled,
  operationalPollingIntervalMs,
  type AdaptiveRefreshController,
  type RefreshRunContext,
} from '@delivery/shared'
import { formatBRL, ORDER_STATUS_LABELS, type OrderStatus } from '@delivery/shared/constants'
import { api } from '../lib/api'
import { webPushFor } from '../lib/push'
import CustomerPushControl from '../components/CustomerPushControl.vue'
import MapPicker from '../components/MapPicker.vue'

type Item = {
  id: string
  nameSnapshot: string
  quantity: number
  totalCents: number
  note: string | null
  options: { id: string; label: string }[]
}
type Incident = { id: string; type: string; state: string; outcome: string | null; currentDeadlineAt: string | null; selectedResolution: string | null; correctionAddressId: string | null }
type FulfillmentRun = { runId: string; resourceKind: 'CORRECTION_RUN' | 'RESCUE_RUN'; status: string; legStatus: string; pickupMode: string | null; items: { name: string; quantity: number }[]; createdAt: string }
type RouteChange = { id: string; status: string; version: number; responseDeadlineAt: string | null; createdAt: string }
type IncidentRead = { incidents: Incident[]; fulfillmentRuns: FulfillmentRun[]; routeChanges: RouteChange[] }
type Address = { id: string; label: string | null; addressText: string; reference: string | null; lat: number; lng: number }
type Order = {
  id: string
  status: OrderStatus
  fulfillment: 'DELIVERY' | 'PICKUP'
  paymentMethod: string
  subtotalCents: number
  deliveryFeeCents: number | null
  totalCents: number
  addressText: string | null
  cancelReason: string | null
  cancelRequestedAt: string | null
  createdAt: string
  items: Item[]
  storeName: string
  storePhone: string | null
  storeSlug: string
  driverName: string | null
  payment: { qrCode: string | null; qrCodeBase64: string | null; expiresAt: string | null } | null
  paymentResolution: 'PROCESSING' | 'NOT_CHARGED' | 'REFUNDED' | 'REVIEW_REQUIRED' | null
  handoff: { code: string; mode: 'FIXED' | 'PER_ORDER'; customerMayConfirm: boolean } | null
  cancellationPolicy?: {
    action: 'DIRECT' | 'REQUEST_STORE' | 'NONE'
    reason: string
    lateEligibleAt: string | null
    requiresInTransitConfirmation: boolean
  }
  amendment: {
    note: string | null
    refundCents: number
    newTotalCents: number
    items: { nameSnapshot: string; oldQuantity: number; newQuantity: number }[]
  } | null
  events: { status: OrderStatus; createdAt: string; note: string | null }[]
  conversationUnreadCount: number
  postDeliveryClaimDeadlineAt?: string | null
}

const route = useRoute()
const order = ref<Order | null>(null)
const error = ref('')
const copied = ref(false)
const isCancelling = ref(false)
const confirmingHandoff = ref(false)
const incidents = ref<Incident[]>([])
const fulfillmentRuns = ref<FulfillmentRun[]>([])
const routeChanges = ref<RouteChange[]>([])
const addresses = ref<Address[]>([])
const claimItemId = ref('')
const claimOptionId = ref('')
const claimQuantity = ref(1)
const claimComponents = ref<Array<{ kind: 'ITEM' | 'OPTION'; orderItemId: string; orderItemOptionId?: string; quantity: number; label: string }>>([])
const claimPreference = ref<'REFUND' | 'REDELIVERY'>('REFUND')
const claimType = ref<'ITEM_MISSING' | 'ITEM_WRONG' | 'ITEM_DAMAGED'>('ITEM_MISSING')
const incidentBusy = ref(false)
const delayedAddressId = ref('')
const correctionAddressId = ref('')
const showNewAddress = ref(false)
const newAddressPurpose = ref<'DELAYED' | 'CORRECTION'>('DELAYED')
const newAddress = reactive({ label: '', addressText: '', reference: '', lat: -23.55, lng: -51.93 })
const showDelayedWarning = ref(false)
const delayedTrigger = ref<HTMLButtonElement | null>(null)
const delayedPrimary = ref<HTMLButtonElement | null>(null)
const now = ref(Date.now())
let clockTimer: ReturnType<typeof setInterval> | undefined
let coordinator: AdaptiveRefreshController | undefined
let disposeHealth: (() => void) | undefined
const push = webPushFor('CUSTOMER')
const pollingEnabled = operationalPollingEnabled(import.meta.env.VITE_DISABLE_POLLING)
const pollingIntervalMs = operationalPollingIntervalMs(
  import.meta.env.VITE_OPERATIONAL_POLL_INTERVAL_MS,
)
function refresh(): Promise<void> {
  return coordinator?.refresh() ?? Promise.resolve()
}

const STEPS: OrderStatus[] = ['PENDING', 'ACCEPTED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY', 'DELIVERED']

async function load(ctx: RefreshRunContext): Promise<void> {
  try {
    const orderId = route.params.orderId as string
    const [next, incidentResult, addressRows] = await Promise.all([
      api<Order>(`/orders/${orderId}`),
      api<IncidentRead>(`/orders/${orderId}/incidents`),
      api<Address[]>('/me/addresses'),
    ])
    if (ctx.isStale()) return
    order.value = next
    incidents.value = incidentResult?.incidents ?? []
    fulfillmentRuns.value = incidentResult?.fulfillmentRuns ?? []
    routeChanges.value = incidentResult?.routeChanges ?? []
    addresses.value = addressRows ?? []
    error.value = ''
  } catch (e) {
    if (!ctx.isStale()) error.value = e instanceof Error ? e.message : 'Erro'
  }
}

async function openClaim() {
  if (!order.value || claimComponents.value.length === 0 || incidentBusy.value) return
  incidentBusy.value = true; error.value = ''
  try {
    await api(`/orders/${order.value.id}/incidents/item-claim`, {
      method: 'POST', body: JSON.stringify({
        type: claimType.value, preference: claimPreference.value,
        components: claimComponents.value.map((component) => ({
          kind: component.kind,
          orderItemId: component.orderItemId,
          ...(component.orderItemOptionId ? { orderItemOptionId: component.orderItemOptionId } : {}),
          quantity: component.quantity,
        })),
        requestId: crypto.randomUUID(),
      }),
    })
    claimComponents.value = []
    await refresh()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível abrir a reclamação.' }
  finally { incidentBusy.value = false }
}

function addClaimComponent() {
  const item = selectedClaimItem.value
  if (!item) return
  const kind = claimOptionId.value ? 'OPTION' as const : 'ITEM' as const
  const key = `${item.id}:${claimOptionId.value || 'ITEM'}`
  if (claimComponents.value.some((component) => `${component.orderItemId}:${component.orderItemOptionId || 'ITEM'}` === key)) return
  if (claimComponents.value.some((component) => component.orderItemId === item.id && (kind === 'ITEM' || component.kind === 'ITEM'))) {
    error.value = 'Não misture o item inteiro com um adicional do mesmo item.'
    return
  }
  const option = item.options.find((entry) => entry.id === claimOptionId.value)
  claimComponents.value.push({
    kind, orderItemId: item.id, ...(option ? { orderItemOptionId: option.id } : {}),
    quantity: Math.min(item.quantity, Math.max(1, Math.trunc(claimQuantity.value))),
    label: option ? `${item.nameSnapshot}: ${option.label}` : item.nameSnapshot,
  })
}

async function disputeIncident(incidentId: string) {
  if (!order.value || incidentBusy.value) return
  incidentBusy.value = true
  try { await api(`/orders/${order.value.id}/incidents/${incidentId}/dispute`, { method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID() }) }); await refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível contestar.' }
  finally { incidentBusy.value = false }
}

async function uploadIncidentEvidence(incidentId: string, event: Event) {
  const input = event.target as HTMLInputElement; const file = input.files?.[0]; input.value = ''
  if (!order.value || !file) return
  incidentBusy.value = true
  try { await api(`/orders/${order.value.id}/incidents/${incidentId}/evidence`, { method: 'POST', headers: { 'Content-Type': file.type }, body: file }); await refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível anexar a foto.' }
  finally { incidentBusy.value = false }
}

async function proposeDelayedAddress() {
  if (!order.value || !delayedAddressId.value || incidentBusy.value) return
  incidentBusy.value = true
  try { await api(`/orders/${order.value.id}/delayed-address-change`, { method: 'POST', body: JSON.stringify({ addressId: delayedAddressId.value, requestId: crypto.randomUUID() }) }); await refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível propor o endereço.' }
  finally { incidentBusy.value = false }
}

function beginNewAddress(purpose: 'DELAYED' | 'CORRECTION') {
  newAddressPurpose.value = purpose
  showNewAddress.value = true
}

async function saveNewAddress() {
  if (incidentBusy.value) return
  incidentBusy.value = true; error.value = ''
  try {
    const created = await api<Address>('/me/addresses', {
      method: 'POST',
      body: JSON.stringify({
        label: newAddress.label || undefined,
        addressText: newAddress.addressText,
        reference: newAddress.reference || undefined,
        lat: newAddress.lat,
        lng: newAddress.lng,
      }),
    })
    addresses.value = [...addresses.value, created]
    if (newAddressPurpose.value === 'DELAYED') delayedAddressId.value = created.id
    else correctionAddressId.value = created.id
    showNewAddress.value = false
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Não foi possível salvar o endereço.'
  } finally { incidentBusy.value = false }
}

async function proposeCorrectionAddress(incidentId: string) {
  if (!order.value || !correctionAddressId.value || incidentBusy.value) return
  incidentBusy.value = true; error.value = ''
  try {
    await api(`/orders/${order.value.id}/incidents/${incidentId}/correction-address`, {
      method: 'POST',
      body: JSON.stringify({ addressId: correctionAddressId.value, requestId: crypto.randomUUID() }),
    })
    await refresh()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Não foi possível propor o endereço para a reentrega.'
  } finally { incidentBusy.value = false }
}

function onCustomerPush(event: Event) {
  const detail = (event as CustomEvent<{ topic?: string; orderId?: string }>).detail
  if ((detail?.topic === 'customer-orders' || detail?.topic === 'order-conversations')
    && detail.orderId === route.params.orderId) void refresh()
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
  window.addEventListener('delivery:push', onCustomerPush)
  clockTimer = setInterval(() => (now.value = Date.now()), 1000)
})
onBeforeUnmount(() => {
  coordinator?.dispose()
  disposeHealth?.()
  clearInterval(clockTimer)
  window.removeEventListener('delivery:push', onCustomerPush)
})

const stepIndex = computed(() => (order.value ? STEPS.indexOf(order.value.status) : -1))
const isFinal = computed(() => order.value && ['DELIVERED', 'CANCELLED', 'DELIVERY_FAILED'].includes(order.value.status))
const activeIncident = computed(() => incidents.value.find((incident) => !incident.outcome) ?? null)
const selectedClaimItem = computed(() => order.value?.items.find((item) => item.id === claimItemId.value) ?? null)
const claimEligible = computed(() => order.value?.status === 'DELIVERED'
  && Boolean(order.value.postDeliveryClaimDeadlineAt)
  && new Date(order.value.postDeliveryClaimDeadlineAt!).getTime() > now.value
  && !activeIncident.value)
const lateAddressEligible = computed(() => Boolean(order.value?.cancellationPolicy?.lateEligibleAt)
  && !isFinal.value
  && now.value >= new Date(order.value!.cancellationPolicy!.lateEligibleAt!).getTime())
const hasActiveCorrectionRun = computed(() => fulfillmentRuns.value.some((run) =>
  run.resourceKind === 'CORRECTION_RUN' && !['COMPLETED', 'FAILED', 'CANCELLED'].includes(run.status)))
function canProposeCorrectionAddress(incident: Incident) {
  return !incident.outcome
    && ['ITEM_MISSING', 'ITEM_WRONG', 'ITEM_DAMAGED', 'GOODS_DAMAGED_IN_TRANSIT'].includes(incident.type)
    && ['AWAITING_STORE', 'IN_CORRECTION'].includes(incident.state)
    && !hasActiveCorrectionRun.value
}
const paymentCountdown = computed(() => {
  const exp = order.value?.payment?.expiresAt
  if (!exp) return null
  const ms = new Date(exp).getTime() - now.value
  if (ms <= 0) return 'instantes'
  const m = Math.floor(ms / 60000)
  const s = Math.floor((ms % 60000) / 1000)
  return `${m}m${String(s).padStart(2, '0')}s`
})

function copyPix() {
  const qrCode = order.value?.payment?.qrCode
  if (!qrCode) return
  navigator.clipboard.writeText(qrCode)
  copied.value = true
  setTimeout(() => (copied.value = false), 3000)
}

async function cancel(skipConfirmation = false) {
  if (!order.value || isCancelling.value) return
  const message = order.value.status === 'AWAITING_PAYMENT'
    ? 'Cancelar o pagamento e o pedido? Se a cobrança for aprovada ao mesmo tempo, o estorno será solicitado automaticamente.'
    : 'Cancelar este pedido?'
  if (!skipConfirmation && !confirm(message)) return
  isCancelling.value = true
  try {
    await api(`/orders/${order.value.id}/cancel`, {
      method: 'POST',
      body: JSON.stringify(order.value.cancellationPolicy?.requiresInTransitConfirmation ? { confirmInTransitCancellation: true } : {}),
    })
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
  } finally {
    isCancelling.value = false
  }
}

function beginCancel() {
  if (order.value?.cancellationPolicy?.requiresInTransitConfirmation) {
    showDelayedWarning.value = true
    return
  }
  void cancel()
}

function closeDelayedWarning() { showDelayedWarning.value = false }

watch(showDelayedWarning, async (visible) => {
  await nextTick()
  if (visible) delayedPrimary.value?.focus()
  else delayedTrigger.value?.focus()
})

async function requestCancel() {
  if (!order.value) return
  const note = prompt('Motivo (opcional):') ?? undefined
  try {
    await api(`/orders/${order.value.id}/cancel-request`, { method: 'POST', body: JSON.stringify({ note }) })
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
  }
}

async function resolveAmendment(action: 'approve' | 'reject') {
  if (!order.value) return
  const label = action === 'approve' ? 'Aprovar a alteração?' : 'Recusar? O pedido será CANCELADO.'
  if (!confirm(label)) return
  try {
    await api(`/orders/${order.value.id}/amendments/current/${action}`, { method: 'POST' })
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
  }
}

async function confirmHandoff() {
  if (!order.value?.handoff?.customerMayConfirm || confirmingHandoff.value) return
  if (!confirm('Confirmar que o pedido foi recebido?')) return
  confirmingHandoff.value = true
  try {
    await api(`/orders/${order.value.id}/handoff/confirm`, { method: 'POST', body: '{}' })
  } catch (cause) {
    // A confirmação pode ter vencido uma corrida com o código do entregador.
    // Recarregar o estado autoritativo evita exibir uma falha falsa se já terminou.
    error.value = cause instanceof Error ? cause.message : 'Não foi possível confirmar.'
  } finally {
    await refresh()
    if (order.value?.status === 'DELIVERED') error.value = ''
    confirmingHandoff.value = false
  }
}
</script>

<template>
  <main class="mx-auto max-w-lg space-y-4 p-4">
    <CustomerPushControl />
    <p v-if="error" class="text-red-600">{{ error }}</p>
    <template v-if="order">
      <h1 class="text-xl font-bold">Pedido — {{ order.storeName }}</h1>
      <RouterLink v-if="order.status !== 'AWAITING_PAYMENT'" :to="`/pedido/${order.id}/conversas`" class="inline-block underline">
        Conversas<span v-if="order.conversationUnreadCount"> ({{ order.conversationUnreadCount }} não lidas)</span>
      </RouterLink>
      <a
        v-if="order.storePhone"
        :href="`https://wa.me/55${order.storePhone}`"
        target="_blank"
        class="inline-block rounded border px-2 py-1 text-sm underline"
      >WhatsApp da loja</a>

      <section v-if="order.status === 'CANCELLED'" class="rounded border border-red-300 bg-red-50 p-3">
        <p v-if="order.paymentResolution === 'PROCESSING'">Pedido cancelado. O pagamento ainda está em análise. Se for aprovado, o estorno será realizado automaticamente.</p>
        <p v-else-if="order.paymentResolution === 'NOT_CHARGED'">Pedido cancelado — nenhuma cobrança foi concluída.</p>
        <p v-else-if="order.paymentResolution === 'REFUNDED'">Pedido cancelado — pagamento estornado.</p>
        <p v-else-if="order.paymentResolution === 'REVIEW_REQUIRED'">Pedido cancelado — confirmação financeira em análise.</p>
        <p v-else>Cancelado{{ order.cancelReason ? ` — ${order.cancelReason}` : '' }}</p>
      </section>
      <section v-else-if="order.status === 'DELIVERY_FAILED'" class="rounded border border-red-300 bg-red-50 p-3">
        Entrega não realizada. Entre em contato com a loja.
      </section>
      <section v-else-if="order.status === 'AWAITING_PAYMENT' && order.payment?.qrCode" class="space-y-2 rounded border border-blue-300 bg-blue-50 p-3">
        <p class="font-semibold">Pague com PIX para confirmar o pedido</p>
        <img
          v-if="order.payment.qrCodeBase64"
          :src="`data:image/png;base64,${order.payment.qrCodeBase64}`"
          class="mx-auto h-48 w-48"
          alt="QR Code PIX"
        />
        <div class="flex gap-2">
          <input :value="order.payment.qrCode" readonly class="flex-1 rounded border bg-white p-2 text-xs" />
          <button class="rounded bg-black px-3 text-white" @click="copyPix">Copiar</button>
        </div>
        <p class="text-xs text-gray-600">
          {{ copied ? 'Copiado! Cole no app do seu banco.' : 'Escaneie o QR ou copie o código.' }}
          <span v-if="paymentCountdown"> Expira em {{ paymentCountdown }}.</span>
        </p>
      </section>
      <section v-else-if="order.status === 'AWAITING_PAYMENT'" class="rounded border border-blue-300 bg-blue-50 p-3">
        <p>Aguardando confirmação do pagamento…</p>
        <p v-if="paymentCountdown" class="mt-1 text-sm text-gray-600">Esta tentativa expira em {{ paymentCountdown }}.</p>
      </section>
      <ol v-else class="space-y-1">
        <li
          v-for="(s, i) in STEPS"
          :key="s"
          class="flex items-center gap-2 text-sm"
          :class="i <= stepIndex ? 'font-semibold' : 'text-gray-400'"
        >
          <span class="h-2 w-2 rounded-full" :class="i <= stepIndex ? 'bg-green-600' : 'bg-gray-300'"></span>
          {{ ORDER_STATUS_LABELS[s] }}
        </li>
      </ol>

      <p v-if="order.driverName && !isFinal" class="rounded border border-blue-200 bg-blue-50 p-2 text-sm">
        🛵 {{ order.driverName }} é seu entregador
      </p>

      <section v-if="order.handoff" class="space-y-2 rounded border border-emerald-300 bg-emerald-50 p-3">
        <p class="font-semibold">Código de {{ order.fulfillment === 'PICKUP' ? 'retirada' : 'recebimento' }}</p>
        <p class="font-mono text-3xl font-bold tracking-[.3em]" aria-label="Código de confirmação de seis dígitos">{{ order.handoff.code }}</p>
        <p class="text-sm">Você pode enviar este código à pessoa que vai receber ou retirar o pedido.</p>
        <button
          v-if="order.handoff.customerMayConfirm"
          data-testid="customer-handoff-confirm"
          type="button"
          :disabled="confirmingHandoff"
          class="w-full rounded bg-emerald-700 p-2 text-white disabled:opacity-50"
          @click="confirmHandoff"
        >{{ confirmingHandoff ? 'Confirmando…' : 'Confirmar recebimento no app' }}</button>
      </section>

      <p v-if="order.cancelRequestedAt && order.status !== 'CANCELLED'" class="rounded border border-yellow-300 bg-yellow-50 p-2 text-sm">
        Cancelamento solicitado — aguardando a loja.
      </p>

      <section v-if="showDelayedWarning" role="alertdialog" aria-modal="true" tabindex="-1" aria-labelledby="delayed-cancel-title" aria-describedby="delayed-cancel-description" class="space-y-3 rounded border-2 border-orange-400 bg-orange-50 p-3" @keydown.esc="closeDelayedWarning" @click.self="closeDelayedWarning">
        <h2 id="delayed-cancel-title" class="font-semibold">O entregador pode já estar com o pedido</h2>
        <p id="delayed-cancel-description" class="text-sm">Se você cancelar agora, o pedido será interrompido e poderá precisar ser devolvido à loja. O direito de cancelamento por atraso continua disponível.</p>
        <div class="flex gap-2">
          <button ref="delayedPrimary" class="flex-1 rounded border p-2" @click="closeDelayedWarning">Continuar aguardando</button>
          <button class="flex-1 rounded bg-red-600 p-2 text-white" :disabled="isCancelling" @click="showDelayedWarning = false; void cancel(true)">Cancelar mesmo assim</button>
        </div>
      </section>

      <section v-if="order.amendment && !isFinal" class="space-y-2 rounded border border-orange-300 bg-orange-50 p-3">
        <p class="font-semibold">A loja propôs uma alteração</p>
        <p v-if="order.amendment.note" class="text-sm italic">"{{ order.amendment.note }}"</p>
        <ul class="text-sm">
          <li v-for="(i, idx) in order.amendment.items" :key="idx">
            {{ i.nameSnapshot }}: {{ i.oldQuantity }}× →
            <strong>{{ i.newQuantity === 0 ? 'remover' : `${i.newQuantity}×` }}</strong>
          </li>
        </ul>
        <p class="text-sm">
          Novo total: <strong>{{ formatBRL(order.amendment.newTotalCents) }}</strong>
          <span v-if="order.amendment.refundCents > 0" class="text-green-700">
            (−{{ formatBRL(order.amendment.refundCents) }}<template v-if="order.paymentMethod.includes('ONLINE')"> — estorno automático</template>)
          </span>
        </p>
        <div class="flex gap-2">
          <button class="flex-1 rounded bg-green-600 p-2 text-white" @click="resolveAmendment('approve')">Aprovar</button>
          <button class="flex-1 rounded border border-red-400 p-2 text-red-600" @click="resolveAmendment('reject')">Recusar (cancela)</button>
        </div>
      </section>

      <section v-if="incidents.length || claimEligible" class="space-y-2 rounded border border-purple-300 bg-purple-50 p-3" aria-live="polite">
        <h2 class="font-semibold">Ajuda com este pedido</h2>
        <ul v-if="incidents.length" class="space-y-2 text-sm">
          <li v-for="incident in incidents" :key="incident.id" class="rounded bg-white p-2">
            <strong>{{ incident.type }}</strong> · {{ incident.outcome ?? incident.state }}
            <span v-if="incident.currentDeadlineAt" class="block text-xs text-gray-500">Prazo: {{ new Date(incident.currentDeadlineAt).toLocaleString('pt-BR') }}</span>
            <div v-if="!incident.outcome" class="mt-2 flex gap-2">
              <button v-if="incident.state === 'IN_CORRECTION'" class="rounded border px-2 py-1" :disabled="incidentBusy" @click="disputeIncident(incident.id)">Contestar decisão</button>
              <label class="cursor-pointer rounded border px-2 py-1">Anexar foto<input class="hidden" type="file" accept="image/jpeg,image/png,image/webp" :disabled="incidentBusy" @change="uploadIncidentEvidence(incident.id, $event)" /></label>
            </div>
            <div v-if="canProposeCorrectionAddress(incident)" class="mt-2 space-y-2 rounded border p-2">
              <label class="block">Endereço alternativo para eventual reentrega
                <select v-model="correctionAddressId" data-testid="correction-address-select" class="mt-1 w-full rounded border p-2">
                  <option value="">Selecione um endereço</option>
                  <option v-for="address in addresses" :key="address.id" :value="address.id">{{ address.label ? `${address.label} — ` : '' }}{{ address.addressText }}</option>
                </select>
              </label>
              <div class="flex flex-wrap gap-2">
                <button type="button" class="rounded border px-2 py-1" @click="beginNewAddress('CORRECTION')">Cadastrar endereço</button>
                <button type="button" data-testid="correction-address-propose" class="rounded border px-2 py-1 disabled:opacity-50" :disabled="!correctionAddressId || incidentBusy" @click="proposeCorrectionAddress(incident.id)">Usar na reentrega</button>
              </div>
              <p v-if="incident.correctionAddressId" class="text-xs text-green-700">Endereço alternativo registrado. A loja escolherá o destino ao criar a reentrega.</p>
            </div>
          </li>
        </ul>
        <div v-if="claimEligible" class="space-y-2 border-t pt-2">
          <label class="block">Problema
            <select v-model="claimType" class="mt-1 w-full rounded border p-2"><option value="ITEM_MISSING">Item faltando</option><option value="ITEM_WRONG">Item errado</option><option value="ITEM_DAMAGED">Item danificado</option></select>
          </label>
          <label class="block">Item
            <select v-model="claimItemId" class="mt-1 w-full rounded border p-2" @change="claimOptionId = ''"><option value="">Selecione</option><option v-for="item in order.items" :key="item.id" :value="item.id">{{ item.nameSnapshot }}</option></select>
          </label>
          <label v-if="selectedClaimItem?.options.length" class="block">Componente
            <select v-model="claimOptionId" class="mt-1 w-full rounded border p-2"><option value="">Item inteiro</option><option v-for="option in selectedClaimItem.options" :key="option.id" :value="option.id">Somente {{ option.label }}</option></select>
          </label>
          <label class="block">Quantidade <input v-model.number="claimQuantity" type="number" min="1" :max="selectedClaimItem?.quantity ?? 1" class="ml-2 w-20 rounded border p-1" /></label>
          <button type="button" class="rounded border px-2 py-1" :disabled="!claimItemId" @click="addClaimComponent">Adicionar componente</button>
          <ul v-if="claimComponents.length" class="space-y-1 text-sm"><li v-for="(component, index) in claimComponents" :key="`${component.orderItemId}:${component.orderItemOptionId ?? 'ITEM'}`" class="flex justify-between rounded bg-white p-2"><span>{{ component.quantity }}× {{ component.label }}</span><button class="underline" @click="claimComponents.splice(index, 1)">Remover</button></li></ul>
          <label class="block">Preferência <select v-model="claimPreference" class="ml-2 rounded border p-1"><option value="REFUND">Reembolso</option><option value="REDELIVERY">Reentrega</option></select></label>
          <button class="rounded bg-purple-700 px-3 py-2 text-white disabled:opacity-50" :disabled="claimComponents.length === 0 || incidentBusy" @click="openClaim">Abrir reclamação</button>
        </div>
        <div v-if="fulfillmentRuns.length" class="border-t pt-2 text-sm">
          <h3 class="font-medium">Histórico de correções e resgates</h3>
          <p v-for="run in fulfillmentRuns" :key="run.runId" class="mt-1 rounded bg-white p-2">
            {{ run.resourceKind === 'CORRECTION_RUN' ? 'Correção' : 'Resgate' }} · {{ run.status }}
            <span v-if="run.items.length" class="block text-xs text-gray-500">{{ run.items.map((item) => `${item.quantity}× ${item.name}`).join(', ') }}</span>
          </p>
        </div>
        <div v-if="routeChanges.length" class="border-t pt-2 text-sm">
          <h3 class="font-medium">Alterações de endereço</h3>
          <p v-for="proposal in routeChanges" :key="proposal.id">Versão {{ proposal.version }} · {{ proposal.status }}</p>
        </div>
      </section>

      <section v-if="lateAddressEligible" class="space-y-2 rounded border border-orange-300 p-3">
        <h2 class="font-semibold">Pedido atrasado: alterar endereço</h2>
        <select v-model="delayedAddressId" data-testid="delayed-address-select" class="w-full rounded border p-2"><option value="">Selecione outro endereço</option><option v-for="address in addresses" :key="address.id" :value="address.id">{{ address.label ? `${address.label} — ` : '' }}{{ address.addressText }}</option></select>
        <div class="flex flex-wrap gap-2">
          <button type="button" data-testid="new-address-open-delayed" class="rounded border px-3 py-2" @click="beginNewAddress('DELAYED')">Cadastrar endereço</button>
          <button data-testid="delayed-address-propose" class="rounded border px-3 py-2 disabled:opacity-50" :disabled="!delayedAddressId || incidentBusy" @click="proposeDelayedAddress">Propor novo endereço</button>
        </div>
      </section>

      <section v-if="showNewAddress" class="space-y-2 rounded border p-3" aria-live="polite">
        <h2 class="font-semibold">Cadastrar novo endereço</h2>
        <label class="block text-sm">Apelido<input v-model="newAddress.label" class="mt-1 w-full rounded border p-2" /></label>
        <label class="block text-sm">Endereço<input v-model="newAddress.addressText" data-testid="new-address-text" required class="mt-1 w-full rounded border p-2" /></label>
        <label class="block text-sm">Referência<input v-model="newAddress.reference" class="mt-1 w-full rounded border p-2" /></label>
        <p class="text-xs text-gray-500">Posicione o pino no local correto.</p>
        <MapPicker :lat="newAddress.lat" :lng="newAddress.lng" @update="({ lat, lng }) => Object.assign(newAddress, { lat, lng })" />
        <div class="flex gap-2">
          <button type="button" class="flex-1 rounded border p-2" @click="showNewAddress = false">Voltar</button>
          <button type="button" data-testid="new-address-save" class="flex-1 rounded bg-black p-2 text-white disabled:opacity-50" :disabled="newAddress.addressText.trim().length < 5 || incidentBusy" @click="saveNewAddress">Salvar endereço</button>
        </div>
      </section>

      <section class="rounded border p-3 text-sm">
        <ul class="space-y-1">
          <li v-for="i in order.items" :key="i.id">
            {{ i.quantity }}× {{ i.nameSnapshot }}
            <span class="text-gray-500">{{ i.options.map((o) => o.label).join(', ') }}</span>
            <span class="float-right">{{ formatBRL(i.totalCents) }}</span>
          </li>
        </ul>
        <hr class="my-2" />
        <p class="flex justify-between"><span>Subtotal</span><span>{{ formatBRL(order.subtotalCents) }}</span></p>
        <p v-if="order.deliveryFeeCents != null" class="flex justify-between"><span>Entrega</span><span>{{ formatBRL(order.deliveryFeeCents) }}</span></p>
        <p class="flex justify-between font-bold"><span>Total</span><span>{{ formatBRL(order.totalCents) }}</span></p>
        <p v-if="order.addressText" class="mt-1 text-gray-500">Entregar em: {{ order.addressText }}</p>
      </section>

      <div v-if="!isFinal" class="flex gap-2">
        <button v-if="order.cancellationPolicy?.action === 'DIRECT'" ref="delayedTrigger" :data-testid="order.status === 'AWAITING_PAYMENT' ? 'cancel-awaiting-payment' : 'cancel-payment'" :disabled="isCancelling" class="flex-1 rounded border border-red-400 p-2 text-red-600 disabled:opacity-50" @click="beginCancel">
          {{ isCancelling ? 'Cancelando…' : order.status === 'AWAITING_PAYMENT' ? 'Cancelar pagamento e pedido' : 'Cancelar pedido' }}
        </button>
        <button
          v-else-if="order.cancellationPolicy?.action === 'REQUEST_STORE' && !order.cancelRequestedAt"
          class="flex-1 rounded border p-2"
          @click="requestCancel"
        >
          Solicitar cancelamento
        </button>
      </div>
      <RouterLink to="/pedidos" class="block text-center text-sm underline">Meus pedidos</RouterLink>
    </template>
  </main>
</template>
