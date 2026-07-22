<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  createAdaptiveRefresh,
  operationalPollingEnabled,
  operationalPollingIntervalMs,
  SUPPORT_ESCALATION_REASONS,
  type AdaptiveRefreshController,
  type OrderConversationKind,
  type RefreshRunContext,
} from '@delivery/shared'
import { webPushFor, type WebPushAudience } from '../lib/push'
import {
  CHANNEL_LABELS,
  PRIVACY_WARNING,
  getChannelMessages,
  listChannels,
  markChannelRead,
  openEscalation,
  sendChannelMessage,
  type ChannelSummary,
  type ConversationMessage,
} from '../lib/conversations'

const props = defineProps<{ orderId: string; audience: Extract<WebPushAudience, 'CUSTOMER' | 'STORE'> }>()

const channels = ref<ChannelSummary[]>([])
const activeKind = ref<OrderConversationKind | null>(null)
const messages = ref<ConversationMessage[]>([])
const nextCursor = ref<string | null>(null)
const draft = ref('')
const error = ref('')
const status = ref('')
const sending = ref(false)
const loadingOlder = ref(false)
const openingEscalation = ref(false)
const showEscalation = ref(false)
const escalationReason = ref<(typeof SUPPORT_ESCALATION_REASONS)[number]>('ORDER_DELAY')
const escalationText = ref('')

const push = webPushFor(props.audience)
const pollingEnabled = operationalPollingEnabled(import.meta.env.VITE_DISABLE_POLLING)
const pollingIntervalMs = operationalPollingIntervalMs(import.meta.env.VITE_OPERATIONAL_POLL_INTERVAL_MS)
let coordinator: AdaptiveRefreshController | undefined
let disposeHealth: (() => void) | undefined

const activeChannel = computed(() => channels.value.find((c) => c.kind === activeKind.value) ?? null)
const writable = computed(() => activeChannel.value?.writable ?? false)
const draftLength = computed(() => Array.from(draft.value.trim().normalize('NFC')).length)
const draftValid = computed(() => draftLength.value >= 1 && draftLength.value <= 1_000)
const escalationLength = computed(() => Array.from(escalationText.value.trim().normalize('NFC')).length)
const REASON_LABELS: Record<string, string> = {
  ORDER_DELAY: 'Atraso no pedido', CANNOT_CONTACT: 'Não consigo contato', ADDRESS_OR_ACCESS: 'Endereço/acesso',
  ITEM_PROBLEM: 'Problema com item', PAYMENT_OR_REFUND: 'Pagamento/estorno', CANCELLATION: 'Cancelamento',
  DRIVER_OR_DELIVERY_PROBLEM: 'Problema na entrega', SAFETY: 'Segurança', OTHER: 'Outro',
}

async function loadMessages(kind: OrderConversationKind, ctx?: RefreshRunContext): Promise<void> {
  const page = await getChannelMessages(props.orderId, kind)
  if (ctx?.isStale() || activeKind.value !== kind) return
  messages.value = page.messages
  nextCursor.value = page.nextCursor
  await markReadIfVisible()
}

async function load(ctx: RefreshRunContext): Promise<void> {
  try {
    const next = await listChannels(props.orderId)
    if (ctx.isStale()) return
    channels.value = next
    if (!activeKind.value || !next.some((channel) => channel.kind === activeKind.value)) {
      activeKind.value = next[0]?.kind ?? null
      messages.value = []
      nextCursor.value = null
    }
    if (activeKind.value) await loadMessages(activeKind.value, ctx)
    error.value = ''
  } catch (e) {
    if (!ctx.isStale()) error.value = e instanceof Error ? e.message : 'Erro ao carregar conversas'
  }
}

function refresh(): Promise<void> {
  return coordinator?.refresh() ?? Promise.resolve()
}

async function markReadIfVisible(): Promise<void> {
  // Mark read only for a visible tab and only through the last displayed message id —
  // never merely because a Push arrived or a hidden tab fetched.
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
  const last = messages.value.at(-1)
  if (!last || !activeKind.value) return
  try { await markChannelRead(props.orderId, activeKind.value, last.id) } catch { /* best effort */ }
}

async function selectChannel(kind: OrderConversationKind): Promise<void> {
  activeKind.value = kind
  messages.value = []
  nextCursor.value = null
  await loadMessages(kind)
}

async function loadOlder(): Promise<void> {
  if (!activeKind.value || !nextCursor.value || loadingOlder.value) return
  const kind = activeKind.value
  const cursor = nextCursor.value
  loadingOlder.value = true
  try {
    const page = await getChannelMessages(props.orderId, kind, cursor)
    if (activeKind.value !== kind || nextCursor.value !== cursor) return
    messages.value = [...page.messages, ...messages.value]
    nextCursor.value = page.nextCursor
  } finally { loadingOlder.value = false }
}

async function send(): Promise<void> {
  const text = draft.value
  if (!draftValid.value || !activeKind.value || sending.value) return
  sending.value = true
  error.value = ''
  try {
    await sendChannelMessage(props.orderId, activeKind.value, crypto.randomUUID(), text)
    draft.value = ''
    status.value = 'Mensagem enviada.'
    await loadMessages(activeKind.value)
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Falha ao enviar'
  } finally {
    sending.value = false
  }
}

async function submitEscalation(): Promise<void> {
  if (!activeKind.value || openingEscalation.value || escalationLength.value < 10 || escalationLength.value > 1_000) return
  openingEscalation.value = true
  try {
    await openEscalation(props.orderId, activeKind.value, crypto.randomUUID(), escalationReason.value, escalationText.value)
    showEscalation.value = false
    escalationText.value = ''
    status.value = 'Atendimento aberto. O suporte foi acionado.'
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Falha ao abrir atendimento'
  } finally { openingEscalation.value = false }
}

function onPush(event: Event): void {
  const detail = (event as CustomEvent<{ topic?: string; orderId?: string }>).detail
  if (detail?.topic === 'order-conversations' && detail.orderId === props.orderId) void refresh()
}

onMounted(() => {
  coordinator = createAdaptiveRefresh({ load, intervalMs: pollingIntervalMs, pollingEnabled, pushHealth: () => push.health() })
  void coordinator.start()
  disposeHealth = push.subscribeHealth(() => coordinator?.syncHealth())
  window.addEventListener('delivery:push', onPush)
})
onBeforeUnmount(() => {
  coordinator?.dispose()
  disposeHealth?.()
  window.removeEventListener('delivery:push', onPush)
})
</script>

<template>
  <section class="conversation-panel" aria-label="Conversas do pedido">
    <p class="privacy-warning" role="note">{{ PRIVACY_WARNING }}</p>

    <div v-if="channels.length > 1" class="tabs" role="tablist">
      <button
        v-for="c in channels" :key="c.kind" role="tab" :aria-selected="c.kind === activeKind"
        class="tab" :class="{ active: c.kind === activeKind }" @click="selectChannel(c.kind)"
      >
        {{ CHANNEL_LABELS[c.kind] }}
        <span v-if="c.unreadCount > 0" class="badge" :aria-label="`${c.unreadCount} não lidas`">{{ c.unreadCount }}</span>
      </button>
    </div>

    <p v-if="error" class="error" role="alert">
      {{ error }} <button type="button" @click="refresh">Tentar novamente</button>
    </p>

    <button v-if="nextCursor" type="button" class="load-older" :disabled="loadingOlder" @click="loadOlder">Carregar mensagens anteriores</button>

    <ul class="messages">
      <li v-for="m in messages" :key="m.id" class="message" :class="{ own: m.own }">
        <span class="sender">{{ m.own ? 'Você' : m.senderRole }}</span>
        <!-- Text is rendered by interpolation only — never v-html — so any markup stays inert. -->
        <span v-if="m.purged" class="purged">Conteúdo removido</span>
        <span v-else class="text">{{ m.text }}</span>
        <time class="at">{{ new Date(m.createdAt).toLocaleString('pt-BR') }}</time>
      </li>
      <li v-if="messages.length === 0" class="empty">Nenhuma mensagem ainda.</li>
    </ul>

    <p aria-live="polite" class="status">{{ status }}</p>

    <form v-if="writable" class="composer" @submit.prevent="send">
      <label class="sr-only" for="conv-draft">Mensagem</label>
      <textarea id="conv-draft" v-model="draft" rows="2" placeholder="Escreva uma mensagem" aria-describedby="conv-limit" />
      <small id="conv-limit">{{ draftLength }}/1000</small>
      <button type="submit" :disabled="sending || !draftValid">Enviar</button>
    </form>
    <p v-else class="readonly">Esta conversa está somente para leitura.</p>

    <div class="escalation">
      <p v-if="activeChannel?.escalationOpen">Atendimento com suporte aberto.</p>
      <button v-else-if="!showEscalation" type="button" @click="showEscalation = true">Falar com o suporte</button>
      <form v-else class="escalation-form" @submit.prevent="submitEscalation">
        <label for="esc-reason">Motivo</label>
        <select id="esc-reason" v-model="escalationReason">
          <option v-for="r in SUPPORT_ESCALATION_REASONS" :key="r" :value="r">{{ REASON_LABELS[r] }}</option>
        </select>
        <label for="esc-text">Descrição</label>
        <textarea id="esc-text" v-model="escalationText" rows="3" aria-describedby="esc-limit" />
        <small id="esc-limit">{{ escalationLength }}/1000</small>
        <div class="escalation-actions">
          <button type="submit" :disabled="openingEscalation || escalationLength < 10 || escalationLength > 1000">Abrir atendimento</button>
          <button type="button" @click="showEscalation = false">Cancelar</button>
        </div>
      </form>
    </div>
  </section>
</template>

<style scoped>
.conversation-panel { display: flex; flex-direction: column; gap: 0.75rem; max-width: 100%; }
.privacy-warning { font-size: 0.85rem; background: #fff8e1; padding: 0.5rem; border-radius: 6px; }
.tabs { display: flex; gap: 0.5rem; flex-wrap: wrap; }
.tab { position: relative; padding: 0.4rem 0.8rem; border: 1px solid #ccc; border-radius: 6px; background: #fff; }
.tab.active { background: #eef; border-color: #99f; }
.badge { background: #d33; color: #fff; border-radius: 999px; padding: 0 0.4rem; margin-left: 0.3rem; font-size: 0.75rem; }
.messages { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 0.4rem; max-height: 50vh; overflow-y: auto; }
.message { display: flex; flex-direction: column; padding: 0.5rem; border-radius: 8px; background: #f4f4f4; }
.message.own { background: #e3f2fd; align-self: flex-end; }
.message .text { white-space: pre-wrap; overflow-wrap: anywhere; }
.message .purged { font-style: italic; color: #777; }
.sender { font-size: 0.75rem; font-weight: 600; }
.at { font-size: 0.7rem; color: #777; }
.composer { display: flex; gap: 0.5rem; }
.composer textarea { flex: 1; resize: vertical; }
.error { color: #b00; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
</style>
