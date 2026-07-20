<script setup lang="ts">
import QRCode from 'qrcode'
import { onBeforeUnmount, ref, watch } from 'vue'

const props = defineProps<{ token: string; expiresAt: string | null }>()
const image = ref('')
const error = ref('')
let generation = 0

watch(() => props.token, async (token) => {
  const current = ++generation
  image.value = ''
  error.value = ''
  if (!token) return
  try {
    const result = await QRCode.toDataURL(token, { errorCorrectionLevel: 'M', margin: 2, width: 320 })
    if (current === generation) image.value = result
  } catch {
    if (current === generation) error.value = 'Não foi possível gerar o QR. Renove ou confirme manualmente.'
  }
}, { immediate: true })

onBeforeUnmount(() => { generation += 1; image.value = '' })
</script>

<template>
  <div class="space-y-2 text-center">
    <img v-if="image" :src="image" alt="QR de confirmação da coleta" class="mx-auto h-64 w-64" />
    <p v-if="expiresAt" class="text-xs text-gray-600">Válido até {{ new Date(expiresAt).toLocaleTimeString('pt-BR') }}</p>
    <p v-if="error" role="alert" class="text-sm text-red-700">{{ error }}</p>
  </div>
</template>
