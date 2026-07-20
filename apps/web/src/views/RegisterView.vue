<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { normalizePassword, passwordCodePointLength } from '@delivery/shared'
import { useRouter } from 'vue-router'
import TurnstileWidget from '../components/TurnstileWidget.vue'
import { useAuthStore } from '../stores/auth'
import type { ApiError } from '../lib/api'

const auth = useAuthStore()
const router = useRouter()

const name = ref('')
const phone = ref('')
const email = ref('')
const password = ref('')
const acceptedTerms = ref(false)
const turnstileToken = ref<string | null>(null)
const error = ref('')
const loading = ref(false)
const riskWarning = ref(false)
const passwordInput = ref<HTMLInputElement | null>(null)
const turnstile = ref<{ reset: () => void } | null>(null)
const passwordLength = computed(() => passwordCodePointLength(normalizePassword(password.value)))
const canSubmit = computed(() => passwordLength.value >= 8 && passwordLength.value <= 128
  && acceptedTerms.value && Boolean(turnstileToken.value) && !loading.value)

watch(password, () => { riskWarning.value = false })

async function chooseAnotherPassword() {
  riskWarning.value = false
  await nextTick()
  passwordInput.value?.focus()
}

async function submit(acceptPasswordRisk = false) {
  if (!canSubmit.value) return
  error.value = ''
  loading.value = true
  try {
    const flow = await auth.registerCustomer({
      name: name.value,
      phone: phone.value || undefined,
      email: email.value,
      password: password.value,
      acceptedTerms: acceptedTerms.value,
      turnstileToken: turnstileToken.value!,
      acceptPasswordRisk,
    })
    await router.replace({ name: 'verify-email', query: { id: flow.verificationId } })
  } catch (e) {
    if ((e as Partial<ApiError>).code === 'PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED') {
      riskWarning.value = true
      turnstileToken.value = null
      turnstile.value?.reset()
      return
    }
    error.value = e instanceof Error ? e.message : 'Erro ao cadastrar'
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <main class="mx-auto max-w-sm p-4">
    <h1 class="text-2xl font-bold">Criar conta</h1>
    <form class="mt-4 space-y-3" @submit.prevent="submit(false)">
      <input v-model="name" type="text" required placeholder="Nome" class="w-full rounded border p-2" autocomplete="name" />
      <input v-model="phone" type="tel" placeholder="WhatsApp (opcional)" class="w-full rounded border p-2" autocomplete="tel" />
      <input v-model="email" type="email" required placeholder="Email" class="w-full rounded border p-2" autocomplete="email" />
      <input ref="passwordInput" v-model="password" type="password" required minlength="8" placeholder="Senha (mín. 8)" class="w-full rounded border p-2" autocomplete="new-password" />
      <label class="flex items-start gap-2 text-sm text-gray-700">
        <input v-model="acceptedTerms" type="checkbox" required class="mt-1" />
        <span>Li e aceito a política de privacidade (LGPD)</span>
      </label>
      <TurnstileWidget ref="turnstile" action="register" @update:token="turnstileToken = $event" />
      <div v-if="riskWarning" aria-live="polite" class="space-y-2 rounded border border-amber-500 p-3 text-sm">
        <p>Esta senha aparece em listas de senhas conhecidas. Recomendamos escolher outra.</p>
        <button type="button" class="w-full rounded bg-black p-2 text-white" @click="chooseAnotherPassword">Escolher outra senha</button>
        <button type="button" :disabled="loading || !turnstileToken" class="w-full rounded border p-2 disabled:opacity-50" @click="submit(true)">Usar mesmo assim</button>
      </div>
      <p v-if="error" class="text-sm text-red-600">{{ error }}</p>
      <button type="submit" :disabled="!canSubmit" class="w-full rounded bg-black p-2 font-semibold text-white disabled:opacity-50">
        {{ loading ? 'Criando…' : 'Criar conta' }}
      </button>
    </form>
    <p class="mt-4 text-sm text-gray-600">
      Já tem conta?
      <RouterLink to="/login" class="underline">Entrar</RouterLink>
    </p>
  </main>
</template>
