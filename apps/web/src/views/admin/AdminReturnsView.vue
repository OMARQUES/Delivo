<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { formatBRL } from '@delivery/shared/constants'
import { api, apiBlob } from '../../lib/api'

type ReturnEvidenceDescriptor = {
  id: string
  contentType: 'image/jpeg' | 'image/png' | 'image/webp'
  createdAt: string
}

type PendingReturn = {
  id: string
  storeName: string
  driverName: string
  driverPhone: string | null
  returnPendingAgeMinutes: number
  returnBasePayCents: number | null
  returnBonusCents: number | null
  returnTotalPayCents: number | null
  failReason: string | null
  driverReturnedAt: string | null
  returnEvidence: ReturnEvidenceDescriptor[]
}
const rows = ref<PendingReturn[]>([])
const error = ref('')
const evidenceUrls = ref<Record<string, string>>({})
let evidenceGeneration = 0

async function syncEvidence(nextRows: PendingReturn[]) {
  const generation = ++evidenceGeneration
  const descriptors = nextRows.flatMap((row) => row.returnEvidence ?? [])
  const wanted = new Set(descriptors.map((descriptor) => descriptor.id))
  const next = { ...evidenceUrls.value }
  for (const [id, url] of Object.entries(next)) {
    if (!wanted.has(id)) {
      URL.revokeObjectURL(url)
      delete next[id]
    }
  }
  await Promise.all(descriptors.map(async (descriptor) => {
    if (next[descriptor.id]) return
    try {
      const blob = await apiBlob(`/return-evidence/${descriptor.id}`)
      const url = URL.createObjectURL(blob)
      if (generation !== evidenceGeneration) URL.revokeObjectURL(url)
      else next[descriptor.id] = url
    } catch {
      // Evidence may expire or be denied while the list is refreshing.
    }
  }))
  if (generation === evidenceGeneration) evidenceUrls.value = next
}

function revokeEvidenceUrls() {
  evidenceGeneration++
  for (const url of Object.values(evidenceUrls.value)) URL.revokeObjectURL(url)
  evidenceUrls.value = {}
}
async function load() {
  try {
    const nextRows = await api<PendingReturn[]>('/admin/returns')
    rows.value = nextRows
    await syncEvidence(nextRows)
  }
  catch (e) { error.value = e instanceof Error ? e.message : 'Erro' }
}
function age(minutes: number) { return minutes < 60 ? `${minutes}min` : `${Math.floor(minutes / 60)}h ${minutes % 60}min` }
async function confirmReturn(row: PendingReturn) {
  if (!confirm(`Confirmar manualmente a devolução de ${row.driverName}?`)) return
  try { await api(`/admin/orders/${row.id}/confirm-return`, { method: 'POST' }); await load() }
  catch (e) { error.value = e instanceof Error ? e.message : 'Erro' }
}
onMounted(load)
onBeforeUnmount(revokeEvidenceUrls)
</script>

<template>
  <main class="mx-auto max-w-4xl p-4">
    <h1 class="text-xl font-bold">Devoluções pendentes</h1>
    <p class="text-sm text-gray-500">Confirmação manual de suporte; não há baixa automática.</p>
    <p v-if="error" class="mt-2 text-sm text-red-600">{{ error }}</p>
    <p v-if="!rows.length" class="mt-4 text-gray-500">Nenhuma devolução pendente.</p>
    <ul class="mt-4 space-y-2">
      <li v-for="row in rows" :key="row.id" class="flex flex-wrap items-center justify-between gap-3 rounded border border-yellow-400 bg-yellow-50 p-3 text-sm">
        <span>
          <strong>{{ row.storeName }}</strong> · {{ row.driverName }}<br>
          <span class="text-gray-600">Pendente há {{ age(row.returnPendingAgeMinutes) }} · frete {{ formatBRL(row.returnBasePayCents ?? 0) }} + rota {{ formatBRL(row.returnBonusCents ?? 0) }} = {{ formatBRL(row.returnTotalPayCents ?? 0) }} · {{ row.failReason }}</span>
          <span v-if="row.driverReturnedAt" class="mt-1 block text-xs font-medium text-blue-800">✓ Entregador declarou a devolução</span>
          <span v-if="row.returnEvidence?.length" class="mt-2 flex gap-2">
            <template v-for="evidence in row.returnEvidence" :key="evidence.id">
              <img v-if="evidenceUrls[evidence.id]" :src="evidenceUrls[evidence.id]" alt="Comprovante da devolução" class="h-20 w-20 rounded border object-cover" />
              <span v-else class="flex h-20 w-20 items-center justify-center rounded border bg-white text-center text-[10px] text-gray-500">Comprovante indisponível</span>
            </template>
          </span>
        </span>
        <button class="rounded bg-black px-3 py-2 text-white" @click="confirmReturn(row)">Confirmar devolução</button>
      </li>
    </ul>
  </main>
</template>
