<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { api } from '../../lib/api'

type Settings = {
  storeAcceptanceTimeoutMinutes: number
  delayedCancellationMinutes: number
  returnRouteBonusPercent: number
  generalPoolPickupProofRequired: boolean
  updatedAt: string
}
const form = reactive({ storeAcceptanceTimeoutMinutes: 10, delayedCancellationMinutes: 90, returnRouteBonusPercent: 50, generalPoolPickupProofRequired: true })
const loading = ref(true)
const saving = ref(false)
const message = ref('')
const error = ref('')

async function load() {
  loading.value = true
  error.value = ''
  try {
    const value = await api<Settings>('/admin/settings')
    form.storeAcceptanceTimeoutMinutes = value.storeAcceptanceTimeoutMinutes
    form.delayedCancellationMinutes = value.delayedCancellationMinutes
    form.returnRouteBonusPercent = value.returnRouteBonusPercent
    form.generalPoolPickupProofRequired = value.generalPoolPickupProofRequired
  } catch (e) { error.value = e instanceof Error ? e.message : 'Não foi possível carregar configurações' }
  finally { loading.value = false }
}
async function save() {
  saving.value = true; error.value = ''; message.value = ''
  try {
    await api<Settings>('/admin/settings', { method: 'PATCH', body: JSON.stringify(form) })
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
      <p v-if="error" role="alert" class="text-red-700">{{ error }}</p>
      <p v-if="message" role="status" class="text-green-700">{{ message }}</p>
      <button :disabled="saving" type="submit" class="border px-4 py-2">{{ saving ? 'Salvando…' : 'Salvar' }}</button>
    </form>
  </main>
</template>
