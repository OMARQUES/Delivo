<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { normalizePassword, passwordCodePointLength } from '@delivery/shared'
import { useRouter } from 'vue-router'
import type { ApiError } from '../lib/api'
import { useRecoveryStore } from '../stores/recovery'

const recovery = useRecoveryStore()
const router = useRouter()
const password = ref('')
const confirmation = ref('')
const loading = ref(false)
const redirecting = ref(false)
const success = ref(false)
const error = ref('')
const riskWarning = ref(false)
const passwordInput = ref<HTMLInputElement | null>(null)
const normalizedPassword = computed(() => normalizePassword(password.value))
const passwordsMatch = computed(() => normalizedPassword.value === normalizePassword(confirmation.value))
const canSubmit = computed(() => (
  passwordCodePointLength(normalizedPassword.value) >= 8
  && passwordCodePointLength(normalizedPassword.value) <= 128
  && passwordsMatch.value
  && !loading.value
))

watch([password, confirmation], () => { riskWarning.value = false })

async function chooseAnotherPassword() {
  riskWarning.value = false
  await nextTick()
  passwordInput.value?.focus()
}

function activeTicket(): string | null {
  const expiry = recovery.resetExpiresAt ? Date.parse(recovery.resetExpiresAt) : Number.NaN
  if (!recovery.resetTicket || !Number.isFinite(expiry) || expiry <= Date.now()) return null
  return recovery.resetTicket
}

async function returnToStart() {
  redirecting.value = true
  recovery.clear()
  await router.replace({ name: 'recovery-start', query: { reason: 'flow-lost' } })
}

async function submit(acceptPasswordRisk = false) {
  const ticket = activeTicket()
  if (!ticket) {
    await returnToStart()
    return
  }
  if (!canSubmit.value) return
  loading.value = true
  error.value = ''
  try {
    await recovery.reset(ticket, normalizedPassword.value, acceptPasswordRisk)
    password.value = ''
    confirmation.value = ''
    success.value = true
  } catch (cause) {
    if ((cause as Partial<ApiError>).code === 'PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED') {
      riskWarning.value = true
      return
    }
    if ((cause as Partial<ApiError>).code === 'FLOW_INVALID_OR_EXPIRED') {
      await returnToStart()
      return
    }
    error.value = cause instanceof Error ? cause.message : 'Não foi possível alterar a senha.'
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  if (!activeTicket()) void returnToStart()
})
</script>

<template>
  <main class="mx-auto max-w-sm p-4">
    <h1 class="text-2xl font-bold">Criar nova senha</h1>
    <template v-if="success">
      <p class="mt-3 text-green-700">Senha alterada. Entre novamente com sua nova senha.</p>
      <RouterLink data-testid="router-link" to="/login" class="mt-4 block text-center underline">
        Ir para o login
      </RouterLink>
    </template>
    <form v-else-if="!redirecting && recovery.resetTicket" class="mt-4 space-y-3" @submit.prevent="submit(false)">
      <p class="text-sm text-gray-600">
        Use de 8 a 128 caracteres. Algumas contas exigem no mínimo 15; usar 15 ou mais funciona para todas. Senhas conhecidas geram um aviso de segurança.
      </p>
      <input
        ref="passwordInput"
        v-model="password"
        type="password"
        minlength="8"
        required
        autocomplete="new-password"
        placeholder="Nova senha"
        class="w-full rounded border p-2"
      />
      <input
        v-model="confirmation"
        data-testid="password-confirmation"
        type="password"
        minlength="8"
        required
        autocomplete="new-password"
        placeholder="Repita a nova senha"
        class="w-full rounded border p-2"
      />
      <p v-if="confirmation && !passwordsMatch" class="text-sm text-red-600">As senhas não coincidem.</p>
      <div v-if="riskWarning" aria-live="polite" class="space-y-2 rounded border border-amber-500 p-3 text-sm">
        <p>Esta senha aparece em listas de senhas conhecidas. Recomendamos escolher outra.</p>
        <button type="button" class="w-full rounded bg-black p-2 text-white" @click="chooseAnotherPassword">Escolher outra senha</button>
        <button type="button" :disabled="loading" class="w-full rounded border p-2 disabled:opacity-50" @click="submit(true)">Usar mesmo assim</button>
      </div>
      <p v-if="error" class="text-sm text-red-600">{{ error }}</p>
      <button
        type="submit"
        :disabled="!canSubmit"
        class="w-full rounded bg-black p-2 text-white disabled:opacity-50"
      >
        {{ loading ? 'Alterando…' : 'Alterar senha' }}
      </button>
    </form>
  </main>
</template>
