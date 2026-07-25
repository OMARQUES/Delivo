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
import { api } from '../lib/api'
import { pushHealth, subscribePushHealth } from '../lib/push'

// OPS-EXCEPTIONS-01 phase 10: opportunities are unified delivery jobs. Original, corrective and
// rescue offers are all jobs with task cards; accept/refuse are the same action regardless of
// origin. Pay is frozen only at accept, so an opportunity card stays intentionally minimal.
type JobTask = { id: string; fulfillment: 'DELIVERY' | 'PICKUP'; status: string; destAddressText: string | null }
type JobCard = { id: string; status: string; pickupSource: 'STORE' | 'DRIVER'; storeName: string; target: 'GENERAL' | 'OWN' | 'SPECIFIC'; tasks: JobTask[]; payCents: number | null }
type JobsResponse = { opportunities: JobCard[]; active: JobCard[] }

const router = useRouter()
const list = ref<JobCard[]>([])
const error = ref('')
const busy = ref('')
let known = new Set<string>()
let firstLoad = true
let coordinator: AdaptiveRefreshController | undefined
let disposeHealth: (() => void) | undefined
const pollingEnabled = operationalPollingEnabled(import.meta.env.VITE_DISABLE_POLLING)
const pollingIntervalMs = operationalPollingIntervalMs(import.meta.env.VITE_OPERATIONAL_POLL_INTERVAL_MS)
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

async function load(ctx: RefreshRunContext): Promise<void> {
  try {
    const res = await api<JobsResponse>('/driver/delivery-jobs')
    if (ctx.isStale()) return
    const jobs = res.opportunities
    const ids = new Set(jobs.map((j) => j.id))
    if (!firstLoad && [...ids].some((id) => !known.has(id))) beep()
    known = ids
    firstLoad = false
    list.value = jobs
  } catch (e) {
    if (!ctx.isStale()) error.value = e instanceof Error ? e.message : 'Erro'
  }
}

async function accept(job: JobCard) {
  busy.value = job.id
  error.value = ''
  try {
    await api(`/driver/delivery-jobs/${job.id}/accept`, { method: 'POST' })
    await router.push('/entregas')
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
    await refresh()
  } finally {
    busy.value = ''
  }
}

async function refuse(job: JobCard) {
  busy.value = job.id
  error.value = ''
  try {
    await api(`/driver/delivery-jobs/${job.id}/refuse`, { method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID() }) })
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Erro'
  } finally {
    busy.value = ''
  }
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
</script>

<template>
  <main class="mx-auto max-w-lg p-4">
    <h1 class="text-xl font-bold">Entregas disponíveis</h1>
    <p v-if="error" class="mt-1 text-sm text-red-600">{{ error }}</p>
    <p v-if="list.length === 0" class="mt-4 text-gray-500">Nenhuma entrega no momento. Avisamos quando pintar!</p>
    <ul class="mt-3 space-y-2">
      <li v-for="job in list" :key="job.id" class="rounded border p-3" :class="job.pickupSource === 'DRIVER' ? 'border-orange-400 bg-orange-50' : ''">
        <p class="font-semibold">{{ job.storeName }}</p>
        <p v-if="job.pickupSource === 'DRIVER'" class="text-xs font-semibold text-orange-700">🔁 Resgate de carga</p>
        <p v-if="job.target !== 'GENERAL'" class="text-xs font-semibold text-blue-700">📍 Direcionado a você</p>
        <p class="text-xs text-gray-500">{{ job.tasks.length }} entrega(s)</p>
        <p class="text-xs text-gray-400">Endereço de entrega liberado após aceitar</p>
        <button
          :disabled="busy === job.id"
          class="mt-2 w-full rounded bg-black p-2 font-semibold text-white disabled:opacity-50"
          @click="accept(job)"
        >{{ busy === job.id ? 'Aceitando...' : 'Aceitar' }}</button>
        <button v-if="job.target !== 'GENERAL'" :disabled="busy === job.id" class="mt-2 w-full rounded border border-red-400 p-2 text-red-600" @click="refuse(job)">Recusar</button>
      </li>
    </ul>
  </main>
</template>
