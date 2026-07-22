<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { api } from '../../lib/api'

type Incident = { id: string; type: string; state: string; orderId: string; createdAt: string }
const incidents = ref<Incident[]>([])
const error = ref('')
const loading = ref(false)

async function load() {
  loading.value = true
  try {
    incidents.value = (await api<{ incidents: Incident[] }>('/admin/incidents?limit=100')).incidents
    error.value = ''
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Falha ao carregar incidentes' }
  finally { loading.value = false }
}
onMounted(load)
</script>

<template>
  <main class="mx-auto max-w-4xl space-y-3 p-4">
    <div class="flex items-center justify-between"><h1 class="text-xl font-bold">Incidentes operacionais</h1><button class="rounded border px-3 py-1" :disabled="loading" @click="load">Atualizar</button></div>
    <p v-if="error" role="alert" class="text-red-600">{{ error }}</p>
    <p v-if="!loading && incidents.length === 0" class="text-gray-500">Nenhum incidente.</p>
    <ul class="space-y-2">
      <li v-for="incident in incidents" :key="incident.id" class="rounded border p-3">
        <p class="font-semibold">{{ incident.type }} · {{ incident.state }}</p>
        <p class="text-xs text-gray-500">Pedido {{ incident.orderId }} · {{ new Date(incident.createdAt).toLocaleString('pt-BR') }}</p>
        <RouterLink class="text-sm underline" :to="`/admin/incidentes/${incident.id}`">Analisar</RouterLink>
      </li>
    </ul>
  </main>
</template>
