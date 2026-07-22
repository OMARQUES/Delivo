<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { createAdaptiveRefresh, operationalPollingEnabled, operationalPollingIntervalMs, type AdaptiveRefreshController, type RefreshRunContext } from '@delivery/shared'
import { listEscalations, type SupportQueueItem } from '../../lib/conversations'
import { webPushFor } from '../../lib/push'

const items = ref<SupportQueueItem[]>([])
const nextCursor = ref<string | null>(null)
const statusFilter = ref<'OPEN' | 'CLOSED'>('OPEN')
const error = ref('')
const pushStatus = ref('')
const loadingOlder = ref(false)
const push = webPushFor('ADMIN')
let coordinator: AdaptiveRefreshController | undefined
let disposeHealth: (() => void) | undefined

async function load(ctx: RefreshRunContext) {
  try {
    const page = await listEscalations(statusFilter.value)
    if (!ctx.isStale()) { items.value = page.items; nextCursor.value = page.nextCursor; error.value = '' }
  } catch (cause) { if (!ctx.isStale()) error.value = cause instanceof Error ? cause.message : 'Erro ao carregar atendimentos' }
}
function refresh() { return coordinator?.refresh() ?? Promise.resolve() }
async function loadOlder() {
  if (!nextCursor.value || loadingOlder.value) return
  const cursor = nextCursor.value
  const filter = statusFilter.value
  loadingOlder.value = true
  try {
    const page = await listEscalations(filter, cursor)
    if (statusFilter.value !== filter || nextCursor.value !== cursor) return
    items.value.push(...page.items); nextCursor.value = page.nextCursor
  }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Erro ao carregar mais atendimentos' }
  finally { loadingOlder.value = false }
}
async function enableAlerts() {
  const result = await push.enable().catch(() => 'registration-failed' as const)
  pushStatus.value = result === 'ok' ? 'Alertas ativados.' : 'Não foi possível ativar alertas.'
}
function onPush(event: Event) {
  const detail = (event as CustomEvent<{ topic?: string }>).detail
  if (detail?.topic === 'support-queue') void refresh()
}
onMounted(() => {
  coordinator = createAdaptiveRefresh({
    load,
    intervalMs: operationalPollingIntervalMs(import.meta.env.VITE_OPERATIONAL_POLL_INTERVAL_MS),
    pollingEnabled: operationalPollingEnabled(import.meta.env.VITE_DISABLE_POLLING),
    pushHealth: () => push.health(),
  })
  void coordinator.start()
  disposeHealth = push.subscribeHealth(() => coordinator?.syncHealth())
  window.addEventListener('delivery:push', onPush)
})
onBeforeUnmount(() => { coordinator?.dispose(); disposeHealth?.(); window.removeEventListener('delivery:push', onPush) })
</script>

<template>
  <main class="mx-auto max-w-3xl space-y-4 p-4">
    <h1 class="text-xl font-bold">Atendimentos</h1>
    <button class="rounded border px-3 py-2" type="button" @click="enableAlerts">Ativar alertas</button>
    <p aria-live="polite">{{ pushStatus }}</p>
    <label>Status
      <select v-model="statusFilter" class="ml-2 border" @change="refresh"><option value="OPEN">Abertos</option><option value="CLOSED">Encerrados</option></select>
    </label>
    <p v-if="error" role="alert">{{ error }} <button type="button" class="underline" @click="refresh">Tentar novamente</button></p>
    <ul class="space-y-2">
      <li v-for="item in items" :key="item.id" class="rounded border p-3">
        <RouterLink :to="`/admin/atendimentos/${item.id}`" class="underline">
          Pedido {{ item.orderId.slice(0, 8) }} · {{ item.reason }}
          <span v-if="item.unreadCount">({{ item.unreadCount }} não lidas)</span>
        </RouterLink>
      </li>
      <li v-if="items.length === 0">Nenhum atendimento.</li>
    </ul>
    <button v-if="nextCursor" type="button" class="underline" :disabled="loadingOlder" @click="loadOlder">Carregar mais</button>
  </main>
</template>
