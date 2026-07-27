<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { installFocusRevalidation } from '@delivery/shared'
import { formatBRL, ORDER_STATUS_LABELS, type OrderStatus } from '@delivery/shared/constants'
import { api } from '../lib/api'
import CustomerPushControl from '../components/CustomerPushControl.vue'

type Order = { id: string; status: OrderStatus; totalCents: number; createdAt: string; fulfillment: string; conversationUnreadCount: number }
type OrderPage = { items: Order[]; nextCursor: string | null }
const orders = ref<Order[]>([])
const nextCursor = ref<string | null>(null)
const loading = ref(true)
const loadingMore = ref(false)
let loadInFlight: Promise<void> | null = null
let disposeFocusRevalidation: (() => void) | undefined

function load(): Promise<void> {
  if (loadInFlight) return loadInFlight
  loadInFlight = (async () => {
    try {
      const page = await api<OrderPage>('/orders')
      orders.value = page.items
      nextCursor.value = page.nextCursor
    } finally {
      loading.value = false
      loadInFlight = null
    }
  })()
  return loadInFlight
}

async function loadMore() {
  if (!nextCursor.value || loadingMore.value) return
  const cursor = nextCursor.value
  loadingMore.value = true
  try {
    const page = await api<OrderPage>(`/orders?cursor=${encodeURIComponent(cursor)}`)
    if (nextCursor.value !== cursor) return
    orders.value.push(...page.items)
    nextCursor.value = page.nextCursor
  } finally {
    loadingMore.value = false
  }
}

function onPush(event: Event) {
  const detail = (event as CustomEvent<{ topic?: string }>).detail
  if (detail?.topic === 'customer-orders' || detail?.topic === 'order-conversations') void load()
}

onMounted(() => {
  void load()
  disposeFocusRevalidation = installFocusRevalidation(() => load(), window)
  window.addEventListener('delivery:push', onPush)
})
onBeforeUnmount(() => {
  disposeFocusRevalidation?.()
  window.removeEventListener('delivery:push', onPush)
})

const dt = (iso: string) =>
  new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
</script>

<template>
  <main class="mx-auto max-w-lg p-4">
    <h1 class="text-xl font-bold">Meus pedidos</h1>
    <CustomerPushControl class="mt-4" />
    <p v-if="loading" class="mt-4 text-gray-500">Carregando…</p>
    <p v-else-if="orders.length === 0" class="mt-4 text-gray-500">
      Nenhum pedido ainda. <RouterLink to="/" class="underline">Ver lojas</RouterLink>
    </p>
    <ul class="mt-4 space-y-2">
      <li v-for="o in orders" :key="o.id">
        <RouterLink :to="`/pedido/${o.id}`" class="flex items-center justify-between rounded border p-3">
          <span>
            <span class="font-medium">{{ ORDER_STATUS_LABELS[o.status] }}</span>
            <span class="block text-xs text-gray-500">
              {{ dt(o.createdAt) }} · {{ o.fulfillment === 'PICKUP' ? 'Retirada' : 'Entrega' }}
            </span>
          </span>
          <span class="font-semibold">{{ formatBRL(o.totalCents) }}</span>
        </RouterLink>
        <RouterLink v-if="o.status !== 'AWAITING_PAYMENT'" :to="`/pedido/${o.id}/conversas`" class="ml-3 text-sm underline">
          Conversas<span v-if="o.conversationUnreadCount"> ({{ o.conversationUnreadCount }} não lidas)</span>
        </RouterLink>
      </li>
    </ul>
    <button
      v-if="nextCursor"
      type="button"
      class="mt-4 w-full rounded border p-2 text-sm underline"
      :disabled="loadingMore"
      @click="loadMore"
    >
      {{ loadingMore ? 'Carregando…' : 'Carregar mais pedidos' }}
    </button>
  </main>
</template>
