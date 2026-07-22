<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import {
  createAdaptiveRefresh,
  operationalPollingEnabled,
  operationalPollingIntervalMs,
  type AdaptiveRefreshController,
  type RefreshRunContext,
} from '@delivery/shared'
import { formatBRL } from '@delivery/shared/constants'
import { api } from '../lib/api'
import { pushHealth, subscribePushHealth } from '../lib/push'

type Available = {
  orderId: string
  status: string
  deliveryFeeCents: number | null
  distanceKm: number | null
  createdAt: string
  storeName: string
  storeAddressText: string
  storeLat: number
  storeLng: number
  perDeliveryCents?: number
  driverRequestTarget?: 'OWN' | 'SPECIFIC'
  requestedDriverId?: string | null
}

type AvailableBatch = {
  batchId: string
  count: number
  feeTotalCents: number
  storeName: string
  storeAddressText: string
  target?: 'GENERAL' | 'OWN' | 'SPECIFIC'
  direct?: boolean
  estimatedExtraCents?: number
}
type RescueRun = { runId: string; status: 'PENDING' | 'OFFERED' | 'ASSIGNED'; dispatchTarget: string; payCents: number; memberCount: number; assignedToMe: boolean; contactDeadlineAt: string | null }
type CorrectionRun = { resourceKind: 'CORRECTION_RUN'; runId: string; status: 'PENDING' | 'OFFERED' | 'ASSIGNED' | 'PICKED_UP'; dispatchTarget: string; payCents: number; pickupMode: 'STORE_PICKUP'; assignedToMe: boolean; storeName: string; storeAddressText: string; destinationAddressText: string | null }

const router = useRouter()
const list = ref<Available[]>([])
const batches = ref<AvailableBatch[]>([])
const rescueRuns = ref<RescueRun[]>([])
const correctionRuns = ref<CorrectionRun[]>([])
const error = ref('')
const accepting = ref('')
const rescuePoints = ref<Record<string, { lat: number; lng: number }>>({})
const available = ref(true)
const inShift = ref(false)
let known = new Set<string>()
let firstLoad = true
let coordinator: AdaptiveRefreshController | undefined
let disposeHealth: (() => void) | undefined
const pollingEnabled = operationalPollingEnabled(import.meta.env.VITE_DISABLE_POLLING)
const pollingIntervalMs = operationalPollingIntervalMs(
  import.meta.env.VITE_OPERATIONAL_POLL_INTERVAL_MS,
)
function refresh(): Promise<void> {
  return coordinator?.refresh() ?? Promise.resolve()
}

function beep() {
  try {
    const ctx = new AudioContext()
    const osc = ctx.createOscillator()
    osc.type = 'square'
    osc.frequency.value = 660
    osc.connect(ctx.destination)
    osc.start()
    setTimeout(() => {
      osc.stop()
      ctx.close()
    }, 500)
  } catch {
    // Sem permissao de audio.
  }
}

type Opportunities = { available: boolean; inShift: boolean; orders: Available[]; batches: AvailableBatch[]; rescueRuns?: RescueRun[]; correctionRuns?: CorrectionRun[] }

async function load(ctx: RefreshRunContext): Promise<void> {
  try {
    // One opportunities read; the pool-vs-shift mode is derived on the server.
    const opp = await api<Opportunities>('/driver/opportunities')
    if (ctx.isStale()) return
    available.value = opp.available
    inShift.value = opp.inShift
    const nextRescueRuns = opp.rescueRuns ?? []
    const nextCorrectionRuns = opp.correctionRuns ?? []
    const ids = new Set([...opp.orders.map((r) => `order:${r.orderId}`), ...opp.batches.map((b) => `batch:${b.batchId}`), ...nextRescueRuns.map((run) => `rescue:${run.runId}`), ...nextCorrectionRuns.map((run) => `correction:${run.runId}`)])
    if (available.value && !firstLoad && [...ids].some((id) => !known.has(id))) beep()
    known = ids
    firstLoad = false
    list.value = opp.orders
    batches.value = opp.batches
    rescueRuns.value = nextRescueRuns
    correctionRuns.value = nextCorrectionRuns
  } catch (e) {
    if (!ctx.isStale()) error.value = e instanceof Error ? e.message : 'Erro'
  }
}

async function correctionAction(run: CorrectionRun, action: 'accept' | 'refuse' | 'complete') {
  accepting.value = run.runId; error.value = ''
  try {
    if (action === 'accept' || action === 'refuse') {
      await api(`/driver/correction-runs/${run.runId}/${action}`, { method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID() }) })
    } else {
      const code = (prompt('Código de entrega do cliente (6 dígitos):') ?? '').trim()
      if (!/^\d{6}$/.test(code)) return
      await api(`/driver/correction-runs/${run.runId}/complete`, { method: 'POST', body: JSON.stringify({ code, requestId: crypto.randomUUID() }) })
    }
    await refresh()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível operar a correção.' }
  finally { accepting.value = '' }
}

async function locationSample() {
  const position = await new Promise<GeolocationPosition>((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 10_000 }))
  return { lat: position.coords.latitude, lng: position.coords.longitude, accuracyM: position.coords.accuracy, sampleTimestamp: new Date(position.timestamp).toISOString() }
}

async function rescueAction(run: RescueRun, action: 'accept' | 'refuse' | 'arrive' | 'transfer' | 'source-unavailable') {
  accepting.value = run.runId; error.value = ''
  try {
    if (action === 'accept') await api(`/driver/rescue-runs/${run.runId}/accept`, { method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID() }) })
    else if (action === 'refuse') await api(`/driver/rescue-runs/${run.runId}/refuse`, { method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID() }) })
    else if (action === 'arrive') await api(`/driver/rescue-runs/${run.runId}/arrive`, { method: 'POST', body: JSON.stringify({ location: await locationSample(), requestId: crypto.randomUUID() }) })
    else if (action === 'source-unavailable') await api(`/driver/rescue-runs/${run.runId}/source-unavailable`, { method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID() }) })
    else {
      const code = prompt('Código de transferência de 6 dígitos informado pelo entregador atual:') ?? ''
      if (!/^\d{6}$/.test(code)) return
      await api(`/driver/rescue-runs/${run.runId}/transfer`, { method: 'POST', body: JSON.stringify({ code, location: await locationSample(), requestId: crypto.randomUUID() }) })
      await router.push('/entregas')
    }
    await refresh()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível operar o resgate.' }
  finally { accepting.value = '' }
}

async function showRescuePoint(run: RescueRun) {
  accepting.value = run.runId; error.value = ''
  try {
    rescuePoints.value[run.runId] = await api(`/driver/rescue-runs/${run.runId}/source-point`, {
      method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID() }),
    })
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível abrir o ponto privado.' }
  finally { accepting.value = '' }
}

function onPush(event: Event) {
  const detail = (event as CustomEvent<{ topic?: string }>).detail
  if (detail?.topic === 'driver-offers' || detail?.topic === 'driver-orders') void refresh()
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
})

async function accept(o: Available) {
  accepting.value = o.orderId
  error.value = ''
  try {
    await api(`/driver/orders/${o.orderId}/${inShift.value ? 'accept-shift' : 'accept'}`, { method: 'POST' })
    await router.push('/entregas')
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
    await refresh()
  } finally {
    accepting.value = ''
  }
}

async function acceptBatch(batch: AvailableBatch) {
  accepting.value = batch.batchId
  error.value = ''
  try {
    await api(`/driver/batches/${batch.batchId}/accept`, { method: 'POST' })
    await router.push('/entregas')
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
    await refresh()
  } finally {
    accepting.value = ''
  }
}

async function refuseOrder(orderId: string) {
  try { await api(`/driver/orders/${orderId}/refuse-direct`, { method: 'POST' }); await refresh() }
  catch (e) { error.value = e instanceof Error ? e.message : 'Erro' }
}

async function refuseTargetBatch(batchId: string) {
  try { await api(`/driver/batches/${batchId}/refuse`, { method: 'POST' }); await refresh() }
  catch (e) { error.value = e instanceof Error ? e.message : 'Erro' }
}
</script>

<template>
  <main class="mx-auto max-w-lg p-4">
    <h1 class="text-xl font-bold">Entregas disponíveis</h1>
    <p v-if="inShift" class="mt-1 text-sm text-blue-700">Mostrando somente pedidos da loja do turno.</p>
    <p v-if="!available" class="mt-2 rounded bg-yellow-100 p-2 text-sm text-yellow-800">
      Você está indisponível — ative no topo para receber entregas
    </p>
    <p v-if="error" class="mt-1 text-sm text-red-600">{{ error }}</p>
    <p v-if="list.length === 0 && batches.length === 0 && rescueRuns.length === 0 && correctionRuns.length === 0" class="mt-4 text-gray-500">Nenhuma entrega no momento. Avisamos quando pintar!</p>
    <section v-if="correctionRuns.length" class="mt-3 space-y-2">
      <h2 class="font-semibold">Reentregas corretivas</h2>
      <article v-for="run in correctionRuns" :key="run.runId" class="rounded border border-purple-400 bg-purple-50 p-3">
        <p class="font-semibold">{{ run.storeName }} · {{ formatBRL(run.payCents) }}</p>
        <p class="text-xs text-gray-600">Coleta: {{ run.storeAddressText }}</p>
        <p v-if="run.assignedToMe && run.destinationAddressText" class="text-xs text-gray-600">Destino: {{ run.destinationAddressText }}</p>
        <div v-if="!run.assignedToMe" class="mt-2 flex gap-2"><button class="rounded bg-black px-3 py-2 text-white" :disabled="accepting === run.runId" @click="correctionAction(run, 'accept')">Aceitar reentrega</button><button class="rounded border px-3 py-2" :disabled="accepting === run.runId" @click="correctionAction(run, 'refuse')">Recusar</button></div>
        <p v-else-if="run.status === 'ASSIGNED'" class="mt-2 text-xs">Aguarde a loja confirmar a coleta.</p>
        <button v-else-if="run.status === 'PICKED_UP'" class="mt-2 rounded bg-black px-3 py-2 text-white" :disabled="accepting === run.runId" @click="correctionAction(run, 'complete')">Confirmar entrega</button>
      </article>
    </section>
    <section v-if="rescueRuns.length" class="mt-3 space-y-2">
      <h2 class="font-semibold">Resgates de carga</h2>
      <article v-for="run in rescueRuns" :key="run.runId" class="rounded border border-orange-400 bg-orange-50 p-3">
        <p class="font-semibold">{{ run.memberCount }} pedido(s) · {{ formatBRL(run.payCents) }}</p>
        <p class="text-xs text-gray-600">O ponto exato será liberado somente após aceitar.</p>
        <div v-if="!run.assignedToMe" class="mt-2 flex gap-2"><button class="rounded bg-black px-3 py-2 text-white" :disabled="accepting === run.runId" @click="rescueAction(run, 'accept')">Aceitar resgate</button><button class="rounded border px-3 py-2" :disabled="accepting === run.runId" @click="rescueAction(run, 'refuse')">Recusar</button></div>
        <div v-else class="mt-2 space-y-2"><div class="flex flex-wrap gap-2"><button class="rounded border px-2 py-1" @click="showRescuePoint(run)">Ver ponto privado</button><button class="rounded border px-2 py-1" @click="rescueAction(run, 'arrive')">Registrar chegada</button><button class="rounded bg-black px-2 py-1 text-white" @click="rescueAction(run, 'transfer')">Receber carga</button><button v-if="run.contactDeadlineAt && Date.now() >= new Date(run.contactDeadlineAt).getTime()" class="rounded border border-red-500 px-2 py-1 text-red-600" @click="rescueAction(run, 'source-unavailable')">Origem indisponível</button></div><a v-if="rescuePoints[run.runId]" :href="`https://www.google.com/maps/search/?api=1&query=${rescuePoints[run.runId]!.lat},${rescuePoints[run.runId]!.lng}`" target="_blank" rel="noopener" class="text-sm underline">Abrir ponto do resgate no mapa</a></div>
      </article>
    </section>
    <ul class="mt-3 space-y-2">
      <li v-for="batch in batches" :key="batch.batchId" class="rounded border border-blue-300 bg-blue-50 p-3">
        <div class="flex items-center justify-between">
          <div>
            <p class="font-semibold">📦 Pacote — {{ batch.count }} entregas</p>
            <p v-if="batch.direct" class="text-xs font-semibold text-blue-700">📍 Direcionado a você</p>
            <p class="text-xs text-gray-500">{{ batch.storeName }} · coleta: {{ batch.storeAddressText }}</p>
          </div>
          <div class="text-right">
            <p class="font-bold">{{ formatBRL(inShift ? (batch.estimatedExtraCents ?? 0) : batch.feeTotalCents) }}</p>
            <p class="text-xs text-gray-500">{{ inShift ? 'extra estimado' : 'frete total' }}</p>
          </div>
        </div>
        <button
          :disabled="accepting === batch.batchId"
          class="mt-2 w-full rounded bg-black p-2 font-semibold text-white disabled:opacity-50"
          @click="acceptBatch(batch)"
        >{{ accepting === batch.batchId ? 'Aceitando...' : 'Aceitar pacote' }}</button>
        <button v-if="batch.direct" class="mt-2 w-full rounded border border-red-400 p-2 text-red-600" @click="refuseTargetBatch(batch.batchId)">Recusar pacote</button>
      </li>
    </ul>
    <ul class="mt-3 space-y-2">
      <li v-for="o in list" :key="o.orderId" class="rounded border p-3">
        <div class="flex items-center justify-between">
          <div>
            <p class="font-semibold">{{ o.storeName }}</p>
            <p v-if="o.driverRequestTarget === 'SPECIFIC'" class="text-xs font-semibold text-blue-700">📍 Direcionado a você</p>
            <p class="text-xs text-gray-500">Coleta: {{ o.storeAddressText }}</p>
            <p class="text-xs text-gray-400">Endereço de entrega liberado após aceitar</p>
            <p v-if="o.distanceKm" class="text-xs text-gray-500">~{{ o.distanceKm.toFixed(1) }} km até o cliente</p>
          </div>
          <div class="text-right">
            <p class="font-bold">{{ formatBRL(inShift ? (o.perDeliveryCents ?? 0) : (o.deliveryFeeCents ?? 0)) }}</p>
            <p class="text-xs text-gray-500">{{ inShift ? 'extra' : 'frete' }}</p>
          </div>
        </div>
        <button
          :disabled="accepting === o.orderId"
          class="mt-2 w-full rounded bg-black p-2 font-semibold text-white disabled:opacity-50"
          @click="accept(o)"
        >
          {{ accepting === o.orderId ? 'Aceitando...' : 'Aceitar entrega' }}
        </button>
        <button v-if="o.driverRequestTarget === 'SPECIFIC'" class="mt-2 w-full rounded border border-red-400 p-2 text-red-600" @click="refuseOrder(o.orderId)">Recusar</button>
      </li>
    </ul>
  </main>
</template>
