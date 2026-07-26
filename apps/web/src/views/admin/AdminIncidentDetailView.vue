<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { api } from '../../lib/api'

/**
 * OPS-EXCEPTIONS-01 phase 10: ADMIN detail over the unified incident envelope.
 * The admin sees the envelope, its audit trail and the current custody holder, and closes the
 * incident with an explicit outcome. Exact rescue coordinates are never part of this DTO.
 */

type Detail = {
  incident: {
    id: string
    family: string
    type: string
    visibility: string
    orderId: string
    storeName: string
    affectedTaskId: string | null
    originRole: string
    currentDeadlineAt: string | null
    holdsStoreProceeds: boolean
    outcome: string | null
    createdAt: string
    closedAt: string | null
    privateNote: string | null
    publicReasonCode: string | null
  }
  events: Array<{ code: string; actorRole: string; createdAt: string }>
  holder: { assignmentId: string; driverUserId: string; driverName: string; jobId: string } | null
}

// Only administrative closures. Effectful outcomes (refund, redelivery, return, rescue) are
// produced by their own flows; the admin cannot stamp them here.
const OUTCOMES = ['ADMIN_RESOLVED', 'NO_REFUND', 'RESPONSIBILITY_RECORDED'] as const

const route = useRoute()
const detail = ref<Detail | null>(null)
const error = ref('')
const busy = ref(false)
const note = ref('')
const outcome = ref<string>('ADMIN_RESOLVED')

async function load() {
  try {
    detail.value = await api<Detail>(`/admin/fulfillment-incidents/${route.params.incidentId as string}`)
    error.value = ''
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Falha ao carregar'
  }
}

async function resolve() {
  if (busy.value || !detail.value) return
  if (!confirm(`Encerrar o incidente como ${outcome.value}?`)) return
  busy.value = true
  try {
    await api(`/admin/fulfillment-incidents/${detail.value.incident.id}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ outcome: outcome.value, note: note.value || undefined, requestId: crypto.randomUUID() }),
    })
    note.value = ''
    await load()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Falha ao encerrar'
  } finally {
    busy.value = false
  }
}

onMounted(load)
</script>

<template>
  <main class="mx-auto max-w-3xl space-y-3 p-4">
    <RouterLink to="/admin/incidentes" class="underline">← Fila</RouterLink>
    <p v-if="error" role="alert" class="text-red-600">{{ error }}</p>
    <template v-if="detail">
      <h1 class="text-xl font-bold">
        {{ detail.incident.type }}
        <span class="ml-1 rounded bg-gray-100 px-1 text-sm">{{ detail.incident.family }}</span>
      </h1>
      <p>
        <span v-if="detail.incident.closedAt">Encerrado · <strong>{{ detail.incident.outcome }}</strong></span>
        <span v-else class="font-semibold text-orange-700">Aberto</span>
        <span v-if="detail.incident.holdsStoreProceeds" class="ml-1 rounded bg-yellow-100 px-1 text-xs text-yellow-900">retém repasse</span>
      </p>
      <p class="text-xs text-gray-500">
        {{ detail.incident.storeName }} · pedido {{ detail.incident.orderId }} ·
        aberto por {{ detail.incident.originRole }} em {{ new Date(detail.incident.createdAt).toLocaleString('pt-BR') }}
      </p>
      <p v-if="detail.incident.currentDeadlineAt" class="text-xs text-orange-700">
        Prazo: {{ new Date(detail.incident.currentDeadlineAt).toLocaleString('pt-BR') }}
      </p>
      <p v-if="detail.incident.privateNote" class="rounded bg-gray-50 p-2 text-sm">
        Nota privada: {{ detail.incident.privateNote }}
      </p>

      <section v-if="detail.holder" class="rounded border p-3">
        <h2 class="font-semibold">Custódia atual</h2>
        <p class="text-sm">{{ detail.holder.driverName }} · job {{ detail.holder.jobId }}</p>
      </section>

      <section v-if="!detail.incident.closedAt" class="space-y-2 rounded border p-3">
        <h2 class="font-semibold">Encerrar incidente</h2>
        <label class="block text-sm">
          Desfecho
          <select v-model="outcome" aria-label="Desfecho" class="ml-2 rounded border p-1">
            <option v-for="o in OUTCOMES" :key="o" :value="o">{{ o }}</option>
          </select>
        </label>
        <label class="block text-sm">
          Nota privada
          <textarea v-model="note" maxlength="1000" aria-label="Nota privada" class="mt-1 block w-full rounded border p-2" />
        </label>
        <button class="rounded border px-2 py-1 disabled:opacity-40" :disabled="busy" @click="resolve">Encerrar</button>
      </section>

      <section>
        <h2 class="font-semibold">Auditoria</h2>
        <ul class="text-sm">
          <li v-for="event in detail.events" :key="`${event.code}:${event.createdAt}`">
            {{ event.code }} · {{ event.actorRole }} · {{ new Date(event.createdAt).toLocaleString('pt-BR') }}
          </li>
        </ul>
      </section>
    </template>
  </main>
</template>
