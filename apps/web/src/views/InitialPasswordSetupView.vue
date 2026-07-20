<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { normalizePassword, passwordCodePointLength } from '@delivery/shared'
import { useRouter } from 'vue-router'
import type { ApiError } from '../lib/api'
import { useAuthStore } from '../stores/auth'

const auth = useAuthStore()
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
  passwordCodePointLength(normalizedPassword.value) >= 15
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
  const expiry = auth.passwordSetupExpiresAt
    ? Date.parse(auth.passwordSetupExpiresAt)
    : Number.NaN
  if (!auth.passwordSetupTicket || !Number.isFinite(expiry) || expiry <= Date.now()) return null
  return auth.passwordSetupTicket
}

async function returnToGuidance() {
  redirecting.value = true
  auth.clearPasswordSetup()
  await router.replace({
    name: 'verify-email',
    query: { reason: 'password-setup-lost' },
  })
}

async function submit(acceptPasswordRisk = false) {
  if (!activeTicket()) {
    await returnToGuidance()
    return
  }
  if (!canSubmit.value) return
  loading.value = true
  error.value = ''
  try {
    await auth.setupInitialPassword(normalizedPassword.value, acceptPasswordRisk)
    password.value = ''
    confirmation.value = ''
    success.value = true
  } catch (cause) {
    if ((cause as Partial<ApiError>).code === 'PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED') {
      riskWarning.value = true
      return
    }
    if ((cause as Partial<ApiError>).code === 'FLOW_INVALID_OR_EXPIRED') {
      await returnToGuidance()
      return
    }
    error.value = cause instanceof Error ? cause.message : 'Não foi possível ativar a conta.'
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  if (!activeTicket()) void returnToGuidance()
})
</script>

<template>
  <main class="mx-auto max-w-sm p-4">
    <h1 class="text-2xl font-bold">Criar senha da loja</h1>
    <template v-if="success">
      <p class="mt-3 text-green-700">Conta ativada. Entre com sua nova senha.</p>
      <RouterLink data-testid="router-link" to="/login" class="mt-4 block text-center underline">
        Ir para o login
      </RouterLink>
    </template>
    <form v-else-if="!redirecting && auth.passwordSetupTicket" class="mt-4 space-y-3" @submit.prevent="submit(false)">
      <p class="text-sm text-gray-600">Use de 15 a 128 caracteres. Senhas conhecidas geram um aviso de segurança.</p>
      <input
        ref="passwordInput"
        v-model="password"
        type="password"
        minlength="15"
        required
        autocomplete="new-password"
        placeholder="Nova senha"
        class="w-full rounded border p-2"
      />
      <input
        v-model="confirmation"
        data-testid="password-confirmation"
        type="password"
        minlength="15"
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
      <button type="submit" :disabled="!canSubmit" class="w-full rounded bg-black p-2 text-white disabled:opacity-50">
        {{ loading ? 'Ativando…' : 'Ativar conta' }}
      </button>
    </form>
  </main>
</template>
