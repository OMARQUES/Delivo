<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { createAdaptiveRefresh, operationalPollingEnabled, operationalPollingIntervalMs, SUPPORT_ESCALATION_REASONS, type AdaptiveRefreshController, type OrderConversationKind, type RefreshRunContext } from '@delivery/shared'
import { getChannelMessages, listChannels, markChannelRead, openEscalation, sendChannelMessage, type ChannelSummary, type ConversationMessage } from '../lib/conversations'
import { pushHealth, subscribePushHealth } from '../lib/push'

const props = defineProps<{ orderId: string }>()
const channels = ref<ChannelSummary[]>([]); const activeChannelId = ref<string | null>(null)
const messages = ref<ConversationMessage[]>([]); const nextCursor = ref<string | null>(null)
const draft = ref(''); const error = ref(''); const status = ref(''); const sending = ref(false)
const loadingOlder = ref(false); const openingEscalation = ref(false)
const escalationText = ref(''); const escalationReason = ref<(typeof SUPPORT_ESCALATION_REASONS)[number]>('ORDER_DELAY'); const showEscalation = ref(false)
const active = computed(() => channels.value.find((channel) => channel.id === activeChannelId.value) ?? null)
const activeLabel = computed(() => active.value ? `${labels[active.value.kind]}${active.value.generationLabel === 'CORRECAO' ? ' · correção' : ''}` : '')
const draftLength = computed(() => Array.from(draft.value.trim().normalize('NFC')).length)
const escalationLength = computed(() => Array.from(escalationText.value.trim().normalize('NFC')).length)
let coordinator: AdaptiveRefreshController | undefined; let disposeHealth: (() => void) | undefined
const labels: Record<OrderConversationKind, string> = { CUSTOMER_STORE: 'Cliente e loja', CUSTOMER_DRIVER: 'Cliente', STORE_DRIVER: 'Loja' }

async function loadMessages(conversationId: string, ctx?: RefreshRunContext) {
  const page = await getChannelMessages(props.orderId, conversationId); if (ctx?.isStale() || activeChannelId.value !== conversationId) return
  messages.value = page.messages; nextCursor.value = page.nextCursor
  if (document.visibilityState === 'visible' && page.messages.at(-1)) await markChannelRead(props.orderId, conversationId, page.messages.at(-1)!.id).catch(() => {})
}
async function load(ctx: RefreshRunContext) {
  try { const next = await listChannels(props.orderId); if (ctx.isStale()) return; channels.value = next; if (!activeChannelId.value || !next.some((channel) => channel.id === activeChannelId.value)) { activeChannelId.value = next[0]?.id ?? null; messages.value = []; nextCursor.value = null } if (activeChannelId.value) await loadMessages(activeChannelId.value, ctx); error.value = '' }
  catch (cause) { if (!ctx.isStale()) error.value = cause instanceof Error ? cause.message : 'Erro ao carregar conversas' }
}
function refresh() { return coordinator?.refresh() ?? Promise.resolve() }
async function select(conversationId: string) { activeChannelId.value = conversationId; messages.value = []; nextCursor.value = null; await loadMessages(conversationId) }
async function older() { if (!activeChannelId.value || !nextCursor.value || loadingOlder.value) return; const conversationId = activeChannelId.value; const cursor = nextCursor.value; loadingOlder.value = true; try { const page = await getChannelMessages(props.orderId, conversationId, cursor); if (activeChannelId.value !== conversationId || nextCursor.value !== cursor) return; messages.value = [...page.messages, ...messages.value]; nextCursor.value = page.nextCursor } finally { loadingOlder.value = false } }
async function send() { if (!activeChannelId.value || sending.value || draftLength.value < 1 || draftLength.value > 1_000) return; sending.value = true; try { await sendChannelMessage(props.orderId, activeChannelId.value, crypto.randomUUID(), draft.value); draft.value = ''; status.value = 'Mensagem enviada.'; await loadMessages(activeChannelId.value) } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Falha ao enviar' } finally { sending.value = false } }
async function escalate() { if (!activeChannelId.value || openingEscalation.value || escalationLength.value < 10 || escalationLength.value > 1_000) return; openingEscalation.value = true; try { await openEscalation(props.orderId, activeChannelId.value, crypto.randomUUID(), escalationReason.value, escalationText.value); showEscalation.value = false; escalationText.value = ''; status.value = 'Atendimento aberto.'; await refresh() } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Falha ao abrir atendimento' } finally { openingEscalation.value = false } }
function onPush(event: Event) { const detail = (event as CustomEvent<{ topic?: string; orderId?: string }>).detail; if (detail?.topic === 'order-conversations' && detail.orderId === props.orderId) void refresh() }
onMounted(() => { coordinator = createAdaptiveRefresh({ load, intervalMs: operationalPollingIntervalMs(import.meta.env.VITE_OPERATIONAL_POLL_INTERVAL_MS), pollingEnabled: operationalPollingEnabled(import.meta.env.VITE_DISABLE_POLLING), pushHealth }); void coordinator.start(); disposeHealth = subscribePushHealth(() => coordinator?.syncHealth()); window.addEventListener('delivery:push', onPush) })
onBeforeUnmount(() => { coordinator?.dispose(); disposeHealth?.(); window.removeEventListener('delivery:push', onPush) })
</script>

<template>
  <section class="space-y-3" aria-label="Conversas do pedido">
    <p role="note" class="rounded bg-yellow-50 p-2 text-sm">Não compartilhe telefone, e-mail, senhas, dados de pagamento ou códigos.</p>
    <div class="flex flex-wrap gap-2" role="tablist"><button v-for="channel in channels" :key="channel.id" type="button" role="tab" :aria-selected="channel.id === activeChannelId" :data-testid="`driver-channel-${channel.kind}`" class="rounded border p-2" :class="{ 'bg-black text-white': channel.id === activeChannelId }" @click="select(channel.id)">{{ labels[channel.kind] }}<template v-if="channel.generationLabel === 'CORRECAO'"> · correção</template><span v-if="channel.unreadCount"> ({{ channel.unreadCount }})</span></button></div>
    <h2 v-if="activeLabel" class="font-semibold" aria-live="polite">Conversa com: {{ activeLabel }}</h2>
    <p v-if="error" role="alert">{{ error }} <button type="button" class="underline" @click="refresh">Tentar novamente</button></p>
    <button v-if="nextCursor" type="button" class="underline" :disabled="loadingOlder" @click="older">Carregar mensagens anteriores</button>
    <ul class="space-y-2"><li v-for="message in messages" :key="message.id" class="rounded border p-2"><strong>{{ message.own ? 'Você' : message.senderRole }}</strong><p class="whitespace-pre-wrap break-words">{{ message.purged ? 'Conteúdo removido' : message.text }}</p></li><li v-if="messages.length === 0">Nenhuma mensagem.</li></ul>
    <form v-if="active?.writable" @submit.prevent="send"><label for="driver-message">Mensagem</label><textarea id="driver-message" v-model="draft" class="block w-full rounded border p-2" :aria-describedby="'driver-message-limit'" /><small id="driver-message-limit">{{ draftLength }}/1000</small><button type="submit" :disabled="sending || draftLength < 1 || draftLength > 1000" class="block rounded bg-black px-3 py-2 text-white">Enviar</button></form>
    <p v-else>Esta conversa está somente para leitura.</p>
    <p v-if="active?.escalationOpen">Atendimento com suporte aberto.</p>
    <button v-else-if="!showEscalation" type="button" class="underline" @click="showEscalation = true">Falar com suporte</button>
    <form v-else @submit.prevent="escalate"><label for="driver-reason">Motivo</label><select id="driver-reason" v-model="escalationReason"><option v-for="reason in SUPPORT_ESCALATION_REASONS" :key="reason">{{ reason }}</option></select><label for="driver-escalation">Descrição</label><textarea id="driver-escalation" v-model="escalationText" class="block w-full rounded border p-2" /><button type="submit" :disabled="openingEscalation || escalationLength < 10 || escalationLength > 1000">Abrir atendimento</button></form>
    <p aria-live="polite">{{ status }}</p>
  </section>
</template>
