<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { CustomerHandoffCodeMode, CustomerHandoffProfile } from '@delivery/shared'
import { api } from '../lib/api'

const profile = ref<CustomerHandoffProfile | null>(null)
const busy = ref(false)
const message = ref('')
const error = ref('')

async function load() {
  try { profile.value = await api<CustomerHandoffProfile>('/me/handoff-code'); error.value = '' }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível carregar o código.' }
}

async function changeMode(mode: CustomerHandoffCodeMode) {
  if (!profile.value || profile.value.mode === mode || busy.value) return
  if (!confirm('Esta alteração muda imediatamente os códigos dos pedidos em andamento. Continuar?')) return
  busy.value = true; message.value = ''; error.value = ''
  try {
    profile.value = await api<CustomerHandoffProfile>('/me/handoff-code/mode', { method: 'PATCH', body: JSON.stringify({ mode }) })
    message.value = 'Modo atualizado. Consulte o código atual em cada pedido.'
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível alterar.' }
  finally { busy.value = false }
}

async function rotate() {
  if (!profile.value || profile.value.mode !== 'FIXED' || busy.value) return
  if (!confirm('Trocar o código agora? O anterior deixará de funcionar inclusive nos pedidos em andamento.')) return
  busy.value = true; message.value = ''; error.value = ''
  try {
    profile.value = await api<CustomerHandoffProfile>('/me/handoff-code/rotate', { method: 'POST', body: '{}' })
    message.value = 'Código trocado com segurança.'
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Não foi possível trocar.' }
  finally { busy.value = false }
}

onMounted(load)
</script>

<template>
  <main class="mx-auto max-w-lg space-y-5 p-4">
    <h1 class="text-2xl font-bold">Código de recebimento</h1>
    <p v-if="error" role="alert" class="text-red-700">{{ error }}</p>
    <p v-if="message" role="status" class="text-green-700">{{ message }}</p>
    <template v-if="profile">
      <section v-if="profile.mode === 'FIXED'" class="rounded border p-4 text-center">
        <p class="text-sm text-gray-600">Seu código fixo</p>
        <p class="font-mono text-4xl font-bold tracking-[.35em]" aria-label="Código fixo de seis dígitos">{{ profile.code }}</p>
        <p class="mt-2 text-sm">Use-o para confirmar retiradas e entregas. Você pode trocá-lo quando quiser.</p>
        <button type="button" :disabled="busy" class="mt-3 rounded border px-3 py-2" @click="rotate">Trocar código</button>
      </section>
      <section v-else class="rounded border p-4">
        <p class="font-semibold">Código diferente por pedido</p>
        <p class="text-sm">O código aparece na tela de cada pedido assim que estiver disponível. Não há código para trocar aqui.</p>
      </section>
      <fieldset class="space-y-2" :disabled="busy">
        <legend class="font-semibold">Como gerar códigos</legend>
        <label class="flex gap-2"><input type="radio" name="handoff-mode" value="FIXED" :checked="profile.mode === 'FIXED'" @change="changeMode('FIXED')"> Código fixo</label>
        <label class="flex gap-2"><input type="radio" name="handoff-mode" value="PER_ORDER" :checked="profile.mode === 'PER_ORDER'" @change="changeMode('PER_ORDER')"> Código diferente por pedido</label>
      </fieldset>
    </template>
    <nav class="pt-2">
      <RouterLink to="/seguranca" class="underline">Segurança da conta</RouterLink>
    </nav>
  </main>
</template>
