<script setup lang="ts">
import { BrowserQRCodeReader, type IScannerControls } from '@zxing/browser'
import { onBeforeUnmount, onMounted, ref } from 'vue'

const emit = defineEmits<{ decoded: [token: string]; cancel: []; error: [] }>()
const video = ref<HTMLVideoElement | null>(null)
const message = ref('Abrindo câmera…')
let controls: IScannerControls | null = null
let closed = false
let decoded = false

function release() {
  if (closed) return
  closed = true
  controls?.stop()
  controls = null
  const stream = video.value?.srcObject
  if (typeof MediaStream !== 'undefined' && stream instanceof MediaStream) {
    for (const track of stream.getTracks()) track.stop()
  }
  if (video.value) video.value.srcObject = null
}

function cancel() { release(); emit('cancel') }

onMounted(async () => {
  const reader = new BrowserQRCodeReader()
  try {
    const acquired = await reader.decodeFromConstraints(
      { video: { facingMode: { ideal: 'environment' } } },
      video.value!,
      (result) => {
        if (!result || decoded || closed) return
        decoded = true
        emit('decoded', result.getText())
        release()
      },
    )
    controls = acquired
    if (decoded || closed) acquired.stop()
    else message.value = 'Aponte a câmera para o QR exibido pela loja.'
  } catch {
    release()
    message.value = 'Permita o acesso à câmera ou peça à loja a confirmação manual.'
    emit('error')
  }
})

onBeforeUnmount(release)
</script>

<template>
  <section class="space-y-3 rounded border p-3" aria-label="Leitor de QR da coleta">
    <video ref="video" muted playsinline class="w-full rounded bg-black"></video>
    <p role="status" class="text-sm">{{ message }}</p>
    <button type="button" class="w-full rounded border p-2" @click="cancel">Cancelar leitura</button>
  </section>
</template>
