<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { enablePush, pushConfigured, refreshPushRegistration, stopPushForegroundListener } from '../../lib/push'

const showPushButton = ref(pushConfigured())
const pushMessage = ref('')
async function onEnablePush() {
  const result = await enablePush()
  if (result === 'ok') { showPushButton.value = false; pushMessage.value = 'Alertas ativados.' }
  else if (result === 'denied') pushMessage.value = 'Permissão de alertas negada pelo navegador.'
  else if (result === 'unsupported') pushMessage.value = 'Este navegador não suporta alertas.'
  else pushMessage.value = 'Alertas ainda não configurados.'
}
onMounted(() => { void refreshPushRegistration() })
onBeforeUnmount(stopPushForegroundListener)
</script>

<template>
  <div class="min-h-screen">
    <header class="flex items-center gap-4 border-b p-4">
      <span class="font-semibold">Painel da Loja</span>
      <nav class="flex gap-3 text-sm">
        <RouterLink to="/loja/pedidos" class="underline">Pedidos</RouterLink>
        <RouterLink to="/loja/perfil" class="underline">Perfil</RouterLink>
        <RouterLink to="/loja/cardapio" class="underline">Cardápio</RouterLink>
        <RouterLink to="/loja/financeiro" class="underline">Financeiro</RouterLink>
        <RouterLink to="/loja/entregadores" class="underline">Entregadores</RouterLink>
        <RouterLink to="/loja/vagas" class="underline">Vagas</RouterLink>
      </nav>
      <div class="ml-auto text-right text-xs">
        <button v-if="showPushButton" class="underline" @click="onEnablePush">🔔 Ativar alertas</button>
        <span v-else-if="pushMessage" role="status">{{ pushMessage }}</span>
      </div>
    </header>
    <RouterView />
  </div>
</template>
