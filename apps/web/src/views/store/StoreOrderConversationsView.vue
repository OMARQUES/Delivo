<script setup lang="ts">
import { useRoute } from 'vue-router'
import ConversationPanel from '../../components/ConversationPanel.vue'
const route = useRoute()
</script>

<template>
  <main class="mx-auto max-w-lg space-y-4 p-4">
    <RouterLink to="/loja/pedidos" class="underline">Voltar aos pedidos</RouterLink>
    <h1 class="text-xl font-bold">Conversas do pedido</h1>
    <ConversationPanel :order-id="String(route.params.orderId)" audience="STORE" />
  </main>
</template>
