<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { api, apiBlob } from '../../lib/api'

type Detail = {
  incident: { id: string; orderId: string; type: string; state: string; outcome: string | null; responsibility: string | null; privateNote: string | null }
  events: Array<{ code: string; actorRole: string; createdAt: string }>
  evidence: Array<{ id: string; contentType: string; damageCategory: string | null; createdAt: string }>
  rescueRunId: string | null
}
const route = useRoute()
const detail = ref<Detail | null>(null)
const error = ref('')
const busy = ref(false)
const note = ref('')
const responsibility = ref<'STORE' | 'DRIVER'>('STORE')
const overrideKind = ref<'GEOFENCE' | 'CUSTODY' | 'HANDOFF'>('GEOFENCE')
const evidenceUrls = ref<Record<string, string>>({})
const rescuePoint = ref<{ lat: number; lng: number } | null>(null)
function clearEvidence() { for (const url of Object.values(evidenceUrls.value)) URL.revokeObjectURL(url); evidenceUrls.value = {} }
async function load() {
  try {
    const loaded = await api<Detail>(`/admin/incidents/${route.params.incidentId as string}`)
    detail.value = loaded
    clearEvidence()
    await Promise.all((loaded.evidence ?? []).map(async (evidence) => {
      try { evidenceUrls.value[evidence.id] = URL.createObjectURL(await apiBlob(`/incident-evidence/${evidence.id}`)) } catch { /* audited endpoint may expire between reads */ }
    }))
    error.value = ''
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Falha ao carregar' }
}
async function command(command: 'REFUND_EXACT' | 'NO_REFUND' | 'REDELIVERY' | 'RESPONSIBILITY_ONLY') {
  if (busy.value || !detail.value) return
  if (!confirm(`Aplicar ${command}?`)) return
  busy.value = true
  try {
    await api(`/admin/incidents/${detail.value.incident.id}/commands`, {
      method: 'POST', body: JSON.stringify({ command, responsibility: responsibility.value, note: note.value || undefined, requestId: crypto.randomUUID() }),
    })
    await load()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Falha ao decidir' }
  finally { busy.value = false }
}
async function applyOverride() {
  if (busy.value || !detail.value || note.value.trim().length === 0) return
  if (!confirm(`Registrar override ${overrideKind.value}?`)) return
  busy.value = true
  try {
    await api(`/admin/incidents/${detail.value.incident.id}/override`, {
      method: 'POST', body: JSON.stringify({ kind: overrideKind.value, note: note.value, requestId: crypto.randomUUID() }),
    })
    await load()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Falha ao registrar override' }
  finally { busy.value = false }
}
async function revealRescuePoint() {
  if (busy.value || !detail.value?.rescueRunId) return
  busy.value = true
  try {
    rescuePoint.value = await api(`/admin/incidents/${detail.value.incident.id}/rescue-source-point`, {
      method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID() }),
    })
    error.value = ''
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Ponto de resgate indisponível' }
  finally { busy.value = false }
}
onMounted(load)
onBeforeUnmount(clearEvidence)
</script>

<template>
  <main class="mx-auto max-w-3xl space-y-3 p-4">
    <RouterLink to="/admin/incidentes" class="underline">← Fila</RouterLink>
    <p v-if="error" role="alert" class="text-red-600">{{ error }}</p>
    <template v-if="detail">
      <h1 class="text-xl font-bold">{{ detail.incident.type }}</h1>
      <p>Estado: <strong>{{ detail.incident.state }}</strong><span v-if="detail.incident.outcome"> · {{ detail.incident.outcome }}</span></p>
      <p class="text-xs text-gray-500">Pedido {{ detail.incident.orderId }}</p>
      <section v-if="detail.incident.state === 'AWAITING_ADMIN'" class="space-y-2 rounded border p-3">
        <h2 class="font-semibold">Decisão estruturada</h2>
        <label class="block">Responsabilidade <select v-model="responsibility" class="ml-2 rounded border p-1"><option value="STORE">Loja</option><option value="DRIVER">Entregador</option></select></label>
        <label class="block">Nota privada <textarea v-model="note" maxlength="1000" class="mt-1 block w-full rounded border p-2" /></label>
        <div class="flex flex-wrap gap-2"><button class="rounded border px-2 py-1" :disabled="busy" @click="command('REFUND_EXACT')">Reembolso exato</button><button class="rounded border px-2 py-1" :disabled="busy" @click="command('NO_REFUND')">Sem reembolso</button><button class="rounded border px-2 py-1" :disabled="busy" @click="command('REDELIVERY')">Reentrega</button><button class="rounded border px-2 py-1" :disabled="busy" @click="command('RESPONSIBILITY_ONLY')">Só responsabilidade</button></div>
      </section>
      <section v-if="!detail.incident.outcome" class="space-y-2 rounded border p-3">
        <h2 class="font-semibold">Override operacional auditado</h2>
        <p class="text-xs text-gray-600">Não altera valores financeiros nem inventa estados do provedor.</p>
        <label class="block">Tipo <select v-model="overrideKind" class="ml-2 rounded border p-1"><option value="GEOFENCE">Geofence</option><option value="CUSTODY">Custódia</option><option value="HANDOFF">Handoff</option></select></label>
        <button class="rounded border px-2 py-1 disabled:opacity-40" :disabled="busy || note.trim().length === 0" @click="applyOverride">Registrar override</button>
      </section>
      <section v-if="detail.rescueRunId" class="space-y-2 rounded border p-3">
        <h2 class="font-semibold">Local privado do resgate</h2>
        <p class="text-xs text-gray-600">A leitura é explícita, restrita e registrada na auditoria.</p>
        <button class="rounded border px-2 py-1" :disabled="busy" @click="revealRescuePoint">Ver ponto privado</button>
        <a v-if="rescuePoint" :href="`https://www.google.com/maps?q=${rescuePoint.lat},${rescuePoint.lng}`" target="_blank" rel="noopener" class="block underline">Abrir no mapa</a>
      </section>
      <section><h2 class="font-semibold">Auditoria</h2><ul class="text-sm"><li v-for="event in detail.events" :key="`${event.code}:${event.createdAt}`">{{ event.code }} · {{ event.actorRole }} · {{ new Date(event.createdAt).toLocaleString('pt-BR') }}</li></ul></section>
      <section v-if="detail.evidence?.length"><h2 class="font-semibold">Evidências privadas</h2><div class="flex flex-wrap gap-2"><a v-for="evidence in detail.evidence" :key="evidence.id" :href="evidenceUrls[evidence.id]" target="_blank" rel="noopener" class="rounded border p-1"><img v-if="evidenceUrls[evidence.id]" :src="evidenceUrls[evidence.id]" alt="Evidência privada do incidente" class="h-24 w-24 object-cover" /><span v-else class="text-xs">Indisponível</span></a></div></section>
    </template>
  </main>
</template>
