<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { presentPushResult, pushPresentationMessage, type PushPresentationState } from '@delivery/shared'
import {
  enablePush,
  preparePush,
  pushConfigured,
  refreshPushRegistration,
  stopPushForegroundListener,
} from '../../lib/push'
import { storeAvailability } from '../../lib/store-availability'

const showPushButton = ref(pushConfigured())
const pushMessage = ref('')
const pushState = ref<PushPresentationState | null>(null)
const storePaused = storeAvailability.isPaused
const storeAvailabilitySaving = storeAvailability.saving
const storeAvailabilityError = storeAvailability.error

function applyPushResult(result: Awaited<ReturnType<typeof enablePush>>) {
  const presentation = presentPushResult(result, pushConfigured())
  pushState.value = presentation.state
  pushMessage.value = pushPresentationMessage(presentation.state)
  showPushButton.value = presentation.canRetry
}

async function onEnablePush() {
  try {
    applyPushResult(await enablePush())
  } catch {
    applyPushResult('registration-failed')
  }
}

async function refreshPush() {
  try {
    const readiness = await preparePush()
    const result = readiness === 'ready'
      ? await refreshPushRegistration()
      : readiness === 'unsupported' ? 'unsupported' : 'off'
    applyPushResult(result)
  } catch {
    applyPushResult('registration-failed')
  }
}

async function toggleStoreAvailability() {
  if (storePaused.value == null || storeAvailabilitySaving.value) return
  const nextPaused = !storePaused.value
  const pushAttempt = !nextPaused
    ? enablePush().catch(() => 'registration-failed' as const)
    : Promise.resolve(null)
  const changed = await storeAvailability.setPaused(nextPaused)
  const pushResult = await pushAttempt
  if (pushResult) applyPushResult(pushResult)
  if (!changed) return
}

async function refreshStoreAvailability() {
  try {
    await storeAvailability.refresh()
  } catch {
    // Keep the toggle disabled until a later navigation can refresh authority.
  }
}

onMounted(() => {
  void refreshPush()
  void refreshStoreAvailability()
})
onBeforeUnmount(stopPushForegroundListener)
</script>

<template>
  <div class="min-h-screen">
    <header class="flex items-center gap-4 border-b p-4">
      <span class="font-semibold">Painel da Loja</span>
      <nav class="flex gap-3 text-sm">
        <RouterLink to="/loja/pedidos" class="underline">Pedidos</RouterLink>
        <RouterLink to="/loja/operacao" class="underline">Operação</RouterLink>
        <RouterLink to="/loja/perfil" class="underline">Perfil</RouterLink>
        <RouterLink to="/loja/cardapio" class="underline">Cardápio</RouterLink>
        <RouterLink to="/loja/financeiro" class="underline">Financeiro</RouterLink>
        <RouterLink to="/loja/entregadores" class="underline">Entregadores</RouterLink>
        <RouterLink to="/loja/vagas" class="underline">Vagas</RouterLink>
      </nav>
      <div class="ml-auto flex items-center gap-2 text-right text-xs">
        <button
          type="button"
          :disabled="storePaused == null || storeAvailabilitySaving"
          :aria-pressed="storePaused === false"
          class="rounded border px-2 py-1 disabled:opacity-50"
          @click="toggleStoreAvailability"
        >
          {{ storePaused ? 'Pedidos pausados' : 'Recebendo pedidos' }}
        </button>
        <span v-if="storeAvailabilityError" role="status" aria-live="polite">{{ storeAvailabilityError }}</span>
        <button v-if="showPushButton" type="button" class="underline" aria-describedby="store-push-status" @click="onEnablePush">
          🔔 Ativar alertas
        </button>
        <span v-if="pushMessage" id="store-push-status" class="ml-2" role="status" aria-live="polite">{{ pushMessage }}</span>
      </div>
    </header>
    <RouterView />
  </div>
</template>
