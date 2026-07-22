<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { createAdaptiveRefresh, operationalPollingEnabled, operationalPollingIntervalMs, SUPPORT_RESOLUTION_CODES, type AdaptiveRefreshController, type RefreshRunContext } from '@delivery/shared'
import { useRoute } from 'vue-router'
import { closeEscalation, getEscalation, getEscalationMessages, markEscalationRead, replyEscalation, type ConversationMessage, type SupportQueueItem } from '../../lib/conversations'
import { webPushFor } from '../../lib/push'

const route = useRoute()
const id = computed(() => String(route.params.escalationId))
const detail = ref<(SupportQueueItem & { openerRole: string; resolutionCode: string | null }) | null>(null)
const messages = ref<ConversationMessage[]>([])
const draft = ref('')
const note = ref('')
const resolution = ref<(typeof SUPPORT_RESOLUTION_CODES)[number]>('RESOLVED')
const error = ref('')
const status = ref('')
const length = computed(() => Array.from(draft.value.trim().normalize('NFC')).length)
const push = webPushFor('ADMIN')
let coordinator: AdaptiveRefreshController | undefined
let disposeHealth: (() => void) | undefined

async function load(ctx?: RefreshRunContext) {
  try {
    const nextDetail = await getEscalation(id.value)
    if (ctx?.isStale()) return
    detail.value = nextDetail; error.value = ''
    if (nextDetail.status !== 'OPEN') { messages.value = []; return }
    const page = await getEscalationMessages(id.value)
    if (ctx?.isStale()) return
    messages.value = page.messages
    if (document.visibilityState === 'visible' && page.messages.at(-1)) await markEscalationRead(id.value, page.messages.at(-1)!.id)
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Erro ao carregar atendimento' }
}
async function send() {
  if (length.value < 1 || length.value > 1_000) return
  try { await replyEscalation(id.value, crypto.randomUUID(), draft.value); draft.value = ''; status.value = 'Mensagem enviada.'; await coordinator?.refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Falha ao enviar' }
}
async function close() {
  const size = Array.from(note.value.trim().normalize('NFC')).length
  if (size < 10 || size > 1_000) return
  try { await closeEscalation(id.value, crypto.randomUUID(), resolution.value, note.value); status.value = 'Atendimento encerrado.'; await coordinator?.refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Falha ao encerrar' }
}
function onPush(event: Event) { const detail = (event as CustomEvent<{ topic?: string }>).detail; if (detail?.topic === 'support-queue') void coordinator?.refresh() }
onMounted(() => {
  coordinator = createAdaptiveRefresh({ load: (ctx) => load(ctx), intervalMs: operationalPollingIntervalMs(import.meta.env.VITE_OPERATIONAL_POLL_INTERVAL_MS), pollingEnabled: operationalPollingEnabled(import.meta.env.VITE_DISABLE_POLLING), pushHealth: () => push.health() })
  void coordinator.start(); disposeHealth = push.subscribeHealth(() => coordinator?.syncHealth()); window.addEventListener('delivery:push', onPush)
})
onBeforeUnmount(() => { coordinator?.dispose(); disposeHealth?.(); window.removeEventListener('delivery:push', onPush) })
</script>

<template>
  <main class="mx-auto max-w-lg space-y-4 p-4">
    <RouterLink to="/admin/atendimentos" class="underline">Voltar</RouterLink>
    <h1 class="text-xl font-bold">Atendimento</h1>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="detail">Pedido {{ detail.orderId }} · {{ detail.reason }} · {{ detail.status }}</p>
    <p role="note">Não compartilhe senhas, dados de pagamento ou códigos.</p>
    <ul class="space-y-2">
      <li v-for="message in messages" :key="message.id" class="rounded border p-2">
        <strong>{{ message.own ? 'Você' : message.senderRole }}</strong>
        <p class="whitespace-pre-wrap break-words">{{ message.purged ? 'Conteúdo removido' : message.text }}</p>
      </li>
    </ul>
    <form v-if="detail?.status === 'OPEN'" class="space-y-2" @submit.prevent="send">
      <label for="support-message">Mensagem</label><textarea id="support-message" v-model="draft" class="w-full border" />
      <button type="submit" :disabled="length < 1 || length > 1000">Enviar</button>
    </form>
    <form v-if="detail?.status === 'OPEN'" class="space-y-2 border-t pt-3" @submit.prevent="close">
      <label for="support-resolution">Resolução</label><select id="support-resolution" v-model="resolution"><option v-for="code in SUPPORT_RESOLUTION_CODES" :key="code">{{ code }}</option></select>
      <label for="support-note">Nota interna</label><textarea id="support-note" v-model="note" class="w-full border" />
      <button type="submit">Encerrar</button>
    </form>
    <p aria-live="polite">{{ status }}</p>
  </main>
</template>
