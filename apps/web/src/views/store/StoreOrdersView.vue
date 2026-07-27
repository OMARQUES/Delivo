<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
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
 * Read-only commercial history. Every human command lives in /loja/operacao so a
 * Store never has two different surfaces mutating the same fulfillment lifecycle.
 */
type OrderRow = {
  id: string
  status: string
  customerName: string
  customerPhone: string | null
  fulfillment: 'DELIVERY' | 'PICKUP'
  paymentMethod: string
  totalCents: number
  createdAt: string
  conversationUnreadCount?: number
}
type OrderPage = { items: OrderRow[]; nextCursor: string | null }

type OrderDetail = OrderRow & {
  addressText: string | null
  subtotalCents: number
  deliveryFeeCents: number | null
  note?: string | null
  items: Array<{
    id: string
    quantity: number
    nameSnapshot: string
    totalCents: number
    note: string | null
    options: Array<{ id: string; label: string }>
  }>
  events: Array<{ id: string; status: string; createdAt: string }>
}

const active = ref<OrderRow[]>([])
const done = ref<OrderRow[]>([])
const activeCursor = ref<string | null>(null)
const doneCursor = ref<string | null>(null)
const loadingMore = ref<'active' | 'done' | null>(null)
const historyLoaded = ref(false)
const detail = ref<OrderDetail | null>(null)
const detailLoading = ref(false)
const error = ref('')
let detailGeneration = 0
let coordinator: AdaptiveRefreshController | undefined
let disposeHealth: (() => void) | undefined
const push = webPushFor('STORE')

async function load(ctx: RefreshRunContext) {
  try {
    const page = await api<OrderPage>('/store/me/orders?scope=active')
    if (ctx.isStale()) return
    active.value = page.items
    activeCursor.value = page.nextCursor
    error.value = ''
    if (detail.value) void openDetail(detail.value.id)
  } catch (cause) {
    if (!ctx.isStale()) error.value = cause instanceof Error ? cause.message : 'Não foi possível carregar os pedidos.'
  }
}

function refresh() {
  return coordinator?.refresh() ?? Promise.resolve()
}

async function loadHistory(event: Event) {
  const disclosure = event.currentTarget as HTMLDetailsElement
  if (!disclosure.open || historyLoaded.value) return
  try {
    const page = await api<OrderPage>('/store/me/orders?scope=done')
    done.value = page.items
    doneCursor.value = page.nextCursor
    historyLoaded.value = true
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Não foi possível carregar o histórico.'
  }
}

async function loadMore(scope: 'active' | 'done') {
  const cursor = scope === 'active' ? activeCursor.value : doneCursor.value
  if (!cursor || loadingMore.value) return
  loadingMore.value = scope
  try {
    const page = await api<OrderPage>(
      `/store/me/orders?scope=${scope}&cursor=${encodeURIComponent(cursor)}`,
    )
    const current = scope === 'active' ? activeCursor : doneCursor
    if (current.value !== cursor) return
    ;(scope === 'active' ? active.value : done.value).push(...page.items)
    current.value = page.nextCursor
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Não foi possível carregar mais pedidos.'
  } finally {
    loadingMore.value = null
  }
}

async function openDetail(orderId: string) {
  const generation = ++detailGeneration
  detailLoading.value = true
  try {
    const loaded = await api<OrderDetail>(`/store/me/orders/${orderId}`)
    if (generation !== detailGeneration) return
    detail.value = loaded
    error.value = ''
  } catch (cause) {
    if (generation === detailGeneration) {
      error.value = cause instanceof Error ? cause.message : 'Não foi possível abrir o pedido.'
    }
  } finally {
    if (generation === detailGeneration) detailLoading.value = false
  }
}

function closeDetail() {
  detailGeneration += 1
  detail.value = null
  detailLoading.value = false
}

function onStorePush(event: Event) {
  const topic = (event as CustomEvent<{ topic?: string }>).detail?.topic
  if (topic === 'store-orders' || topic === 'order-conversations') void refresh()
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
  window.addEventListener('delivery:push', onStorePush)
})

onBeforeUnmount(() => {
  coordinator?.dispose()
  disposeHealth?.()
  window.removeEventListener('delivery:push', onStorePush)
})

const STATUS_LABELS: Record<string, string> = {
  AWAITING_PAYMENT: 'Aguardando pagamento',
  PENDING: 'Aguardando aceite',
  ACCEPTED: 'Aceito',
  PREPARING: 'Em preparo',
  READY: 'Pronto',
  FULFILLING: 'Em andamento',
  DELIVERED: 'Entregue',
  NOT_FULFILLED: 'Não concluído',
  CANCELLED: 'Cancelado',
}

const statusLabel = (status: string) => STATUS_LABELS[status] ?? status
const createdLabel = (iso: string) => new Date(iso).toLocaleString('pt-BR')
</script>

<template>
  <main class="mx-auto max-w-3xl space-y-5 p-4">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 class="text-xl font-bold">Pedidos</h1>
        <p class="text-sm text-gray-600">Consulta e histórico. Ações ficam em uma única tela operacional.</p>
      </div>
      <RouterLink to="/loja/operacao" class="rounded bg-black px-3 py-2 text-sm font-semibold text-white">
        Ir para Operação
      </RouterLink>
    </div>

    <p v-if="error" role="alert" class="text-sm text-red-700">{{ error }}</p>

    <section aria-labelledby="active-orders">
      <h2 id="active-orders" class="font-semibold">Pedidos atuais</h2>
      <p v-if="active.length === 0" class="mt-2 text-sm text-gray-500">Nenhum pedido em andamento.</p>
      <ul v-else class="mt-2 divide-y border-y">
        <li v-for="order in active" :key="order.id" class="py-3">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p class="font-medium">{{ order.customerName }}</p>
              <p class="text-sm text-gray-600">
                {{ statusLabel(order.status) }} · {{ order.fulfillment === 'DELIVERY' ? 'Entrega' : 'Retirada' }}
              </p>
              <p class="text-xs text-gray-500">{{ createdLabel(order.createdAt) }}</p>
            </div>
            <div class="text-right">
              <p class="font-semibold">{{ formatBRL(order.totalCents) }}</p>
              <button
                :data-order-id="order.id"
                class="mt-1 rounded border px-2 py-1 text-sm underline"
                :disabled="detailLoading"
                @click="openDetail(order.id)"
              >
                Ver detalhes
              </button>
            </div>
          </div>
          <RouterLink :to="`/loja/pedidos/${order.id}/conversas`" class="mt-2 inline-block text-sm underline">
            Conversas<span v-if="order.conversationUnreadCount"> ({{ order.conversationUnreadCount }})</span>
          </RouterLink>
        </li>
      </ul>
      <button v-if="activeCursor" type="button" class="mt-2 rounded border px-3 py-1 text-sm underline" :disabled="loadingMore !== null" @click="loadMore('active')">
        Carregar mais pedidos atuais
      </button>
    </section>

    <details @toggle="loadHistory">
      <summary class="cursor-pointer font-semibold">Concluídos e cancelados</summary>
      <p v-if="historyLoaded && done.length === 0" class="mt-2 text-sm text-gray-500">Nenhum registro recente.</p>
      <ul v-else class="mt-2 divide-y border-y">
        <li v-for="order in done" :key="order.id" class="flex items-center justify-between gap-3 py-3">
          <div>
            <p class="font-medium">{{ order.customerName }}</p>
            <p class="text-sm text-gray-600">{{ statusLabel(order.status) }} · {{ createdLabel(order.createdAt) }}</p>
          </div>
          <button
            :data-order-id="order.id"
            class="rounded border px-2 py-1 text-sm underline"
            :disabled="detailLoading"
            @click="openDetail(order.id)"
          >
            Ver detalhes
          </button>
        </li>
      </ul>
      <button v-if="doneCursor" type="button" class="mt-2 rounded border px-3 py-1 text-sm underline" :disabled="loadingMore !== null" @click="loadMore('done')">
        Carregar mais histórico
      </button>
    </details>

    <div v-if="detail" class="fixed inset-0 z-40 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4" @click.self="closeDetail">
      <section role="dialog" aria-modal="true" aria-labelledby="order-detail-title" class="max-h-[90vh] w-full max-w-xl overflow-auto bg-white p-4 sm:rounded">
        <div class="flex items-start justify-between gap-3">
          <div>
            <h2 id="order-detail-title" class="text-lg font-bold">Pedido — {{ detail.customerName }}</h2>
            <p class="text-sm text-gray-600">{{ statusLabel(detail.status) }}</p>
          </div>
          <button class="rounded border px-2 py-1 text-sm" @click="closeDetail">Fechar</button>
        </div>

        <p v-if="detail.addressText" class="mt-3 text-sm">{{ detail.addressText }}</p>
        <ul class="mt-3 divide-y border-y">
          <li v-for="item in detail.items" :key="item.id" class="py-2 text-sm">
            <span>{{ item.quantity }}× {{ item.nameSnapshot }}</span>
            <span class="float-right">{{ formatBRL(item.totalCents) }}</span>
            <p v-if="item.options.length" class="text-xs text-gray-500">{{ item.options.map((option) => option.label).join(', ') }}</p>
            <p v-if="item.note" class="text-xs text-gray-600">Obs.: {{ item.note }}</p>
          </li>
        </ul>
        <div class="mt-3 space-y-1 text-sm">
          <p class="flex justify-between"><span>Subtotal</span><span>{{ formatBRL(detail.subtotalCents) }}</span></p>
          <p v-if="detail.deliveryFeeCents != null" class="flex justify-between"><span>Entrega</span><span>{{ formatBRL(detail.deliveryFeeCents) }}</span></p>
          <p class="flex justify-between font-bold"><span>Total</span><span>{{ formatBRL(detail.totalCents) }}</span></p>
        </div>
        <RouterLink :to="`/loja/pedidos/${detail.id}/conversas`" class="mt-4 inline-block underline">
          Conversas<span v-if="detail.conversationUnreadCount"> ({{ detail.conversationUnreadCount }})</span>
        </RouterLink>
      </section>
    </div>
  </main>
</template>
