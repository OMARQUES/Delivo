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
const nextCursor = ref<string | null>(null)
const draft = ref('')
const note = ref('')
const resolution = ref<(typeof SUPPORT_RESOLUTION_CODES)[number]>('RESOLVED')
const error = ref('')
const status = ref('')
const loadingOlder = ref(false)
const sending = ref(false)
const closing = ref(false)
const length = computed(() => Array.from(draft.value.trim().normalize('NFC')).length)
const noteLength = computed(() => Array.from(note.value.trim().normalize('NFC')).length)
const noteValid = computed(() => noteLength.value >= 10 && noteLength.value <= 1_000)
const push = webPushFor('ADMIN')
let coordinator: AdaptiveRefreshController | undefined
let disposeHealth: (() => void) | undefined

async function load(ctx?: RefreshRunContext) {
  try {
    const nextDetail = await getEscalation(id.value)
    if (ctx?.isStale()) return
    detail.value = nextDetail; error.value = ''
    if (nextDetail.status !== 'OPEN') { messages.value = []; nextCursor.value = null; return }
    const page = await getEscalationMessages(id.value)
    if (ctx?.isStale()) return
    messages.value = page.messages
    nextCursor.value = page.nextCursor
    if (document.visibilityState === 'visible' && page.messages.at(-1)) await markEscalationRead(id.value, page.messages.at(-1)!.id)
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Erro ao carregar atendimento' }
}
async function loadOlder() {
  const cursor = nextCursor.value
  if (!cursor || loadingOlder.value) return
  loadingOlder.value = true
  try {
    const page = await getEscalationMessages(id.value, cursor)
    if (nextCursor.value !== cursor) return
    messages.value = [...page.messages, ...messages.value]
    nextCursor.value = page.nextCursor
    error.value = ''
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Erro ao carregar mensagens anteriores' }
  finally { loadingOlder.value = false }
}
async function send() {
  if (sending.value || length.value < 1 || length.value > 1_000) return
  sending.value = true
  try { await replyEscalation(id.value, crypto.randomUUID(), draft.value); draft.value = ''; status.value = 'Mensagem enviada.'; await coordinator?.refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Falha ao enviar' }
  finally { sending.value = false }
}
async function close() {
  if (closing.value || !noteValid.value) return
  closing.value = true
  error.value = ''; status.value = ''
  try { await closeEscalation(id.value, crypto.randomUUID(), resolution.value, note.value); status.value = 'Atendimento encerrado.'; await coordinator?.refresh() }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Falha ao encerrar' }
  finally { closing.value = false }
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
    <button v-if="nextCursor" type="button" data-testid="load-older-support" :disabled="loadingOlder" @click="loadOlder">Carregar mensagens anteriores</button>
    <ul class="space-y-2">
      <li v-for="message in messages" :key="message.id" class="rounded border p-2">
        <strong>{{ message.own ? 'Você' : message.senderRole }}</strong>
        <p class="whitespace-pre-wrap break-words">{{ message.purged ? 'Conteúdo removido' : message.text }}</p>
      </li>
    </ul>
    <form v-if="detail?.status === 'OPEN'" class="space-y-2" @submit.prevent="send">
      <label for="support-message">Mensagem</label><textarea id="support-message" v-model="draft" class="w-full border" />
      <button type="submit" :disabled="sending || length < 1 || length > 1000">Enviar</button>
    </form>
    <form v-if="detail?.status === 'OPEN'" data-testid="close-support-form" class="space-y-2 border-t pt-3" @submit.prevent="close">
      <label for="support-resolution">Resolução</label><select id="support-resolution" v-model="resolution"><option v-for="code in SUPPORT_RESOLUTION_CODES" :key="code">{{ code }}</option></select>
      <label for="support-note">Nota interna</label>
      <textarea id="support-note" v-model="note" class="w-full border" required aria-describedby="support-note-limit" />
      <small id="support-note-limit">Mínimo 10 caracteres · {{ noteLength }}/1000</small>
      <button data-testid="close-support" type="submit" :disabled="closing || !noteValid">{{ closing ? 'Encerrando…' : 'Encerrar' }}</button>
    </form>
    <p aria-live="polite">{{ status }}</p>
  </main>
</template>
