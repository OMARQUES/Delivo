<script setup lang="ts">
import { ref } from 'vue'
import { api } from '../../lib/api'

type SupportState = {
  id: string
  status: string
  fulfillment: string
  hasDriver: boolean
  returnPending: boolean
  customerConfirmAvailable: boolean
}

const orderId = ref('')
const state = ref<SupportState | null>(null)
const reason = ref('TECHNICAL_FAILURE')
const note = ref('')
const error = ref('')
const busy = ref(false)

async function lookup() {
  if (!orderId.value || busy.value) return
  busy.value = true; error.value = ''; state.value = null
  try { state.value = await api<SupportState>(`/admin/orders/${orderId.value}/handoff`) }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Pedido não encontrado.' }
  finally { busy.value = false }
}

async function override() {
  if (!state.value || note.value.trim().length < 10 || busy.value) return
  if (!window.confirm('Confirmar a entrega administrativamente? Esta ação é auditada e afeta o financeiro.')) return
  busy.value = true; error.value = ''
  try {
    state.value = await api<SupportState>(`/admin/orders/${state.value.id}/handoff/override`, {
      method: 'POST', body: JSON.stringify({ reason: reason.value, note: note.value }),
    })
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível concluir o pedido.' }
  finally { busy.value = false }
}
</script>

<template>
  <main class="mx-auto max-w-xl space-y-4 p-6">
    <h1 class="text-2xl font-semibold">Confirmação assistida</h1>
    <p class="text-sm text-gray-600">Consulte um pedido exato. Nenhum código do cliente é exibido.</p>
    <form class="flex gap-2" @submit.prevent="lookup">
      <label class="min-w-0 flex-1">ID do pedido
        <input v-model.trim="orderId" required class="mt-1 w-full rounded border p-2" autocomplete="off">
      </label>
      <button :disabled="busy || !orderId" class="self-end rounded border px-4 py-2">Consultar</button>
    </form>
    <p v-if="error" role="alert" class="text-red-700">{{ error }}</p>
    <section v-if="state" class="space-y-3 rounded border p-4">
      <p><strong>Status:</strong> {{ state.status }}</p>
      <p><strong>Atendimento:</strong> {{ state.fulfillment }}</p>
      <p><strong>Entregador:</strong> {{ state.hasDriver ? 'atribuído' : 'não atribuído' }}</p>
      <p><strong>Devolução pendente:</strong> {{ state.returnPending ? 'sim' : 'não' }}</p>
      <label class="block">Motivo
        <select v-model="reason" class="mt-1 w-full rounded border p-2">
          <option value="TECHNICAL_FAILURE">Falha técnica</option>
          <option value="ACCESSIBILITY_EXCEPTION">Exceção de acessibilidade</option>
          <option value="CUSTOMER_CONFIRMED_SUPPORT">Cliente confirmou ao suporte</option>
          <option value="OTHER">Outro</option>
        </select>
      </label>
      <label class="block">Nota obrigatória (10–500 caracteres)
        <textarea v-model="note" minlength="10" maxlength="500" required class="mt-1 w-full rounded border p-2"></textarea>
      </label>
      <button type="button" :disabled="busy || note.trim().length < 10" class="rounded bg-black px-4 py-2 text-white disabled:opacity-40" @click="override">
        Confirmar entrega administrativamente
      </button>
    </section>
  </main>
</template>
