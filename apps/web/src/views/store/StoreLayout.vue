<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { enablePush, pushConfigured, refreshPushRegistration, stopPushForegroundListener } from '../../lib/push'

const showPushButton = ref(pushConfigured())
const pushMessage = ref('')

function applyPushResult(result: Awaited<ReturnType<typeof enablePush>>, fromClick: boolean) {
  if (result === 'ok') {
    showPushButton.value = false
    pushMessage.value = 'Alertas ativados.'
    return
  }
  if (result === 'denied') {
    showPushButton.value = false
    pushMessage.value = 'Alertas bloqueados. Permita notificações nas configurações do navegador e recarregue a página.'
    return
  }
  if (result === 'unsupported') {
    showPushButton.value = false
    pushMessage.value = 'Este navegador não suporta alertas.'
    return
  }
  if (fromClick || !pushConfigured()) {
    showPushButton.value = false
    pushMessage.value = 'Alertas ainda não configurados.'
  }
}

async function onEnablePush() {
  pushMessage.value = ''
  try {
    applyPushResult(await enablePush(), true)
  } catch {
    showPushButton.value = true
    pushMessage.value = 'Não foi possível ativar alertas. Verifique as permissões e tente novamente.'
  }
}
onMounted(async () => {
  try {
    applyPushResult(await refreshPushRegistration(), false)
  } catch {
    showPushButton.value = pushConfigured()
    pushMessage.value = 'Não foi possível verificar os alertas. Tente ativá-los novamente.'
  }
})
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
        <button v-if="showPushButton" type="button" class="underline" aria-describedby="store-push-status" @click="onEnablePush">
          🔔 Ativar alertas
        </button>
        <span v-if="pushMessage" id="store-push-status" class="ml-2" role="status" aria-live="polite">{{ pushMessage }}</span>
      </div>
    </header>
    <RouterView />
  </div>
</template>
