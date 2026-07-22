<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { api } from '../../lib/api'

type Settings = {
  storeAcceptanceTimeoutMinutes: number
  delayedCancellationMinutes: number
  returnRouteBonusPercent: number
  generalPoolPickupProofRequired: boolean
  itemClaimWindowMinutes: number | null
  incidentStoreResponseMinutes: number | null
  routeChangeResponseMinutes: number | null
  deliveryContactMinutes: number | null
  driverNoShowMinutes: number | null
  updatedAt: string
}

const form = reactive({
  storeAcceptanceTimeoutMinutes: 10,
  delayedCancellationMinutes: 90,
  returnRouteBonusPercent: 50,
  generalPoolPickupProofRequired: true,
})
// Incident timers are nullable overrides: empty input => null => environment default.
const timers = reactive<{
  itemClaimWindowMinutes: number | null
  incidentStoreResponseMinutes: number | null
  routeChangeResponseMinutes: number | null
  deliveryContactMinutes: number | null
  driverNoShowMinutes: number | null
}>({
  itemClaimWindowMinutes: null,
  incidentStoreResponseMinutes: null,
  routeChangeResponseMinutes: null,
  deliveryContactMinutes: null,
  driverNoShowMinutes: null,
})
const loading = ref(true)
const saving = ref(false)
const message = ref('')
const error = ref('')

function toOverride(value: unknown): number | null {
  if (value === '' || value === null || value === undefined) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

async function load() {
  loading.value = true
  error.value = ''
  try {
    const value = await api<Settings>('/admin/settings')
    form.storeAcceptanceTimeoutMinutes = value.storeAcceptanceTimeoutMinutes
    form.delayedCancellationMinutes = value.delayedCancellationMinutes
    form.returnRouteBonusPercent = value.returnRouteBonusPercent
    form.generalPoolPickupProofRequired = value.generalPoolPickupProofRequired
    timers.itemClaimWindowMinutes = value.itemClaimWindowMinutes
    timers.incidentStoreResponseMinutes = value.incidentStoreResponseMinutes
    timers.routeChangeResponseMinutes = value.routeChangeResponseMinutes
    timers.deliveryContactMinutes = value.deliveryContactMinutes
    timers.driverNoShowMinutes = value.driverNoShowMinutes
  } catch (e) { error.value = e instanceof Error ? e.message : 'Não foi possível carregar configurações' }
  finally { loading.value = false }
}
async function save() {
  saving.value = true; error.value = ''; message.value = ''
  try {
    const payload = {
      ...form,
      itemClaimWindowMinutes: toOverride(timers.itemClaimWindowMinutes),
      incidentStoreResponseMinutes: toOverride(timers.incidentStoreResponseMinutes),
      routeChangeResponseMinutes: toOverride(timers.routeChangeResponseMinutes),
      deliveryContactMinutes: toOverride(timers.deliveryContactMinutes),
      driverNoShowMinutes: toOverride(timers.driverNoShowMinutes),
    }
    await api<Settings>('/admin/settings', { method: 'PATCH', body: JSON.stringify(payload) })
    message.value = 'Configurações salvas. Elas valem para novos prazos e devoluções.'
  } catch (e) { error.value = e instanceof Error ? e.message : 'Não foi possível salvar' }
  finally { saving.value = false }
}
onMounted(load)
</script>

<template>
  <main class="mx-auto max-w-xl space-y-5 p-6">
    <h1 class="text-2xl font-semibold">Configurações da plataforma</h1>
    <p class="text-sm text-gray-600">Prazos configuráveis. Alterações não recalculam pedidos já criados.</p>
    <p v-if="loading" role="status">Carregando…</p>
    <form v-else class="space-y-4" @submit.prevent="save">
      <label class="block">Aceite da loja (minutos, 1–180)
        <input v-model.number="form.storeAcceptanceTimeoutMinutes" type="number" min="1" max="180" required class="mt-1 block w-full border p-2">
      </label>
      <label class="block">Cancelamento por atraso (minutos, 1–1440)
        <input v-model.number="form.delayedCancellationMinutes" type="number" min="1" max="1440" required class="mt-1 block w-full border p-2">
      </label>
      <label class="block">Bônus rota de devolução (%, 0–100)
        <input v-model.number="form.returnRouteBonusPercent" type="number" min="0" max="100" required class="mt-1 block w-full border p-2">
      </label>
      <label class="flex items-start gap-2">
        <input v-model="form.generalPoolPickupProofRequired" type="checkbox" class="mt-1">
        <span>Exigir confirmação da loja no pool geral quando a preferência da loja for “sem confirmação”.</span>
      </label>

      <fieldset class="space-y-3 border-t pt-4">
        <legend class="text-lg font-medium">Incidentes (deixe vazio para usar o padrão do ambiente)</legend>
        <label class="block">Janela de reclamação pós-entrega (minutos, 10–10080)
          <input v-model.number="timers.itemClaimWindowMinutes" type="number" min="10" max="10080" placeholder="padrão do ambiente" class="mt-1 block w-full border p-2">
        </label>
        <label class="block">Resposta da loja ao incidente (minutos, 1–1440)
          <input v-model.number="timers.incidentStoreResponseMinutes" type="number" min="1" max="1440" placeholder="padrão do ambiente" class="mt-1 block w-full border p-2">
        </label>
        <label class="block">Resposta a mudança de endereço (minutos, 1–15)
          <input v-model.number="timers.routeChangeResponseMinutes" type="number" min="1" max="15" placeholder="padrão do ambiente" class="mt-1 block w-full border p-2">
        </label>
        <label class="block">Janela de contato na entrega (minutos, 1–30)
          <input v-model.number="timers.deliveryContactMinutes" type="number" min="1" max="30" placeholder="padrão do ambiente" class="mt-1 block w-full border p-2">
        </label>
        <label class="block">Não comparecimento do entregador (minutos, 1–30)
          <input v-model.number="timers.driverNoShowMinutes" type="number" min="1" max="30" placeholder="padrão do ambiente" class="mt-1 block w-full border p-2">
        </label>
      </fieldset>

      <p v-if="error" role="alert" class="text-red-700">{{ error }}</p>
      <p v-if="message" role="status" class="text-green-700">{{ message }}</p>
      <button :disabled="saving" type="submit" class="border px-4 py-2">{{ saving ? 'Salvando…' : 'Salvar' }}</button>
    </form>
  </main>
</template>
