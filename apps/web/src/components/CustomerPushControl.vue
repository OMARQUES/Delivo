<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { presentPushResult, pushPresentationMessage, type PushPresentationState } from '@delivery/shared'
import { pushConfigured, webPushFor } from '../lib/push'

const configured = pushConfigured()
const controller = webPushFor('CUSTOMER')
const state = ref<PushPresentationState | null>(null)
const message = ref('')
const busy = ref(false)

function present(result: Parameters<typeof presentPushResult>[0]) {
  const value = presentPushResult(result, configured)
  state.value = value.state
  message.value = pushPresentationMessage(value.state)
}

onMounted(async () => {
  if (!configured) return
  await controller.prepare()
  present(await controller.refresh())
})

onBeforeUnmount(() => controller.stopForeground())

async function enable() {
  if (busy.value) return
  busy.value = true
  try {
    present(await controller.enable())
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section v-if="configured" class="rounded border p-3 text-sm" aria-label="Alertas do pedido">
    <button type="button" class="underline disabled:opacity-50" :disabled="busy" @click="enable">
      {{ busy ? 'Ativando alertas…' : '🔔 Ativar alertas' }}
    </button>
    <p v-if="message" class="mt-1 text-gray-600" role="status" aria-live="polite" :data-state="state">
      {{ message }}
    </p>
  </section>
</template>
