<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { api } from '../../lib/api'

/**
 * OPS-EXCEPTIONS-01 phase 10: one ADMIN inbox over the unified incident envelope.
 * Every family (item claims, delivery attempts, assignment interruptions, cargo damage, safety)
 * shares the same queue instead of a screen per engine.
 */

type Incident = {
  id: string
  family: string
  type: string
  visibility: string
  orderId: string
  storeName: string
  affectedTaskId: string | null
  currentDeadlineAt: string | null
  holdsStoreProceeds: boolean
  outcome: string | null
  createdAt: string
  closedAt: string | null
}

const FAMILIES = ['ITEM_CLAIM', 'DELIVERY_ATTEMPT', 'ASSIGNMENT_INTERRUPTION', 'CARGO_DAMAGE', 'SAFETY'] as const

const incidents = ref<Incident[]>([])
const nextCursor = ref<string | null>(null)
const openByFamily = ref<Record<string, number>>({})
const family = ref<string>('')
const onlyOpen = ref(true)
const error = ref('')
const loading = ref(false)

async function load() {
  loading.value = true
  try {
    const query = new URLSearchParams({ limit: '50' })
    if (family.value) query.set('family', family.value)
    if (onlyOpen.value) query.set('open', 'true')
    const res = await api<{ incidents: Incident[]; nextCursor: string | null; openByFamily: Record<string, number> }>(`/admin/fulfillment-incidents?${query}`)
    incidents.value = res.incidents
    nextCursor.value = res.nextCursor
    openByFamily.value = res.openByFamily
    error.value = ''
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Falha ao carregar incidentes'
  } finally {
    loading.value = false
  }
}

async function loadMore() {
  if (!nextCursor.value || loading.value) return
  const cursor = nextCursor.value
  loading.value = true
  try {
    const query = new URLSearchParams({ limit: '50', cursor })
    if (family.value) query.set('family', family.value)
    if (onlyOpen.value) query.set('open', 'true')
    const res = await api<{ incidents: Incident[]; nextCursor: string | null; openByFamily: Record<string, number> }>(
      `/admin/fulfillment-incidents?${query}`,
    )
    if (nextCursor.value !== cursor) return
    incidents.value.push(...res.incidents)
    nextCursor.value = res.nextCursor
    openByFamily.value = res.openByFamily
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Falha ao carregar incidentes'
  } finally {
    loading.value = false
  }
}
onMounted(load)

const totalOpen = computed(() => Object.values(openByFamily.value).reduce((sum, n) => sum + n, 0))
</script>

<template>
  <main class="mx-auto max-w-4xl space-y-3 p-4">
    <div class="flex items-center justify-between">
      <h1 class="text-xl font-bold">Incidentes ({{ totalOpen }} abertos)</h1>
      <button class="rounded border px-3 py-1" :disabled="loading" @click="load">Atualizar</button>
    </div>

    <div class="flex flex-wrap items-center gap-2 text-sm">
      <select v-model="family" aria-label="Família" class="rounded border p-1" @change="load">
        <option value="">Todas as famílias</option>
        <option v-for="f in FAMILIES" :key="f" :value="f">
          {{ f }}<template v-if="openByFamily[f]"> ({{ openByFamily[f] }})</template>
        </option>
      </select>
      <label class="flex items-center gap-1">
        <input v-model="onlyOpen" type="checkbox" aria-label="Somente abertos" @change="load" />
        Somente abertos
      </label>
    </div>

    <p v-if="error" role="alert" class="text-red-600">{{ error }}</p>
    <p v-if="!loading && incidents.length === 0" class="text-gray-500">Nenhum incidente.</p>
    <ul class="space-y-2">
      <li v-for="incident in incidents" :key="incident.id" class="rounded border p-3">
        <p class="font-semibold">
          {{ incident.type }}
          <span class="ml-1 rounded bg-gray-100 px-1 text-xs">{{ incident.family }}</span>
          <span v-if="incident.holdsStoreProceeds" class="ml-1 rounded bg-yellow-100 px-1 text-xs text-yellow-900">retém repasse</span>
          <span v-if="incident.closedAt" class="ml-1 rounded bg-green-100 px-1 text-xs text-green-900">{{ incident.outcome }}</span>
        </p>
        <p class="text-xs text-gray-500">
          {{ incident.storeName }} · pedido {{ incident.orderId }} · {{ new Date(incident.createdAt).toLocaleString('pt-BR') }}
        </p>
        <p v-if="incident.currentDeadlineAt" class="text-xs text-orange-700">
          Prazo: {{ new Date(incident.currentDeadlineAt).toLocaleString('pt-BR') }}
        </p>
        <RouterLink class="text-sm underline" :to="`/admin/incidentes/${incident.id}`">Analisar</RouterLink>
      </li>
    </ul>
    <button v-if="nextCursor" type="button" class="rounded border px-3 py-1 text-sm underline" :disabled="loading" @click="loadMore">
      Carregar mais incidentes
    </button>
  </main>
</template>
