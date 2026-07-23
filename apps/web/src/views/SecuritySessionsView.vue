<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { SecuritySnapshot, StepUpPurpose } from '@delivery/shared'
import { useAuthStore } from '../stores/auth'
import type { ApiError } from '../lib/api'

const auth = useAuthStore()

const snapshot = ref<SecuritySnapshot | null>(null)
const loadError = ref('')
const actionMessage = ref('')
const busy = ref(false)

// Step-up: a scoped op needs recent auth; when stale we prompt for the current password.
const stepUpOpen = ref(false)
const stepUpPassword = ref('')
const pending = ref<{ purpose: StepUpPurpose; run: (token?: string) => Promise<void> } | null>(null)

// Password change form.
const currentPassword = ref('')
const newPassword = ref('')
const acceptPasswordRisk = ref(false)
const passwordRisk = ref(false)
const passwordMessage = ref('')

function messageFor(error: unknown): string {
  const code = (error as ApiError).code
  if (code === 'REFRESH_CONCURRENT') return 'Sua sessão está sendo renovada. Tente novamente.'
  if (code === 'SESSION_REVOCATION_UNAVAILABLE') return 'Serviço indisponível. Tente novamente em instantes.'
  if (code === 'STEP_UP_INVALID') return 'Senha incorreta. Tente novamente.'
  return (error as ApiError).message || 'Não foi possível concluir a ação.'
}

async function loadSnapshot() {
  loadError.value = ''
  try {
    snapshot.value = await auth.loadSecurity()
  } catch (error) {
    loadError.value = messageFor(error)
  }
}

/** Run a scoped op; if the server requires recent auth (428) open the step-up prompt. */
async function runScoped(purpose: StepUpPurpose, run: (token?: string) => Promise<void>) {
  busy.value = true
  actionMessage.value = ''
  try {
    await run()
    await loadSnapshot()
  } catch (error) {
    if ((error as ApiError).status === 428) {
      pending.value = { purpose, run }
      stepUpOpen.value = true
    } else {
      actionMessage.value = messageFor(error)
    }
  } finally {
    busy.value = false
  }
}

function revokeSession(sessionId: string) {
  return runScoped('SESSION_REVOKE', (token) => auth.revokeSession(sessionId, token))
}

function logoutEverywhere() {
  return runScoped('SESSIONS_REVOKE_ALL', (token) => auth.logoutAll(token))
}

async function confirmStepUp() {
  if (!pending.value || busy.value) return
  busy.value = true
  actionMessage.value = ''
  try {
    const grant = await auth.stepUp(stepUpPassword.value, pending.value.purpose)
    await pending.value.run(grant.stepUpToken)
    stepUpOpen.value = false
    stepUpPassword.value = ''
    pending.value = null
    await loadSnapshot()
  } catch (error) {
    actionMessage.value = messageFor(error)
  } finally {
    busy.value = false
  }
}

function cancelStepUp() {
  stepUpOpen.value = false
  stepUpPassword.value = ''
  pending.value = null
}

async function submitPasswordChange() {
  if (busy.value) return
  busy.value = true
  passwordMessage.value = ''
  try {
    await auth.changePassword(currentPassword.value, newPassword.value, acceptPasswordRisk.value)
    currentPassword.value = ''
    newPassword.value = ''
    acceptPasswordRisk.value = false
    passwordRisk.value = false
    passwordMessage.value = 'Senha alterada. As outras sessões foram encerradas.'
    await loadSnapshot()
  } catch (error) {
    if ((error as ApiError).code === 'PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED') {
      passwordRisk.value = true
      passwordMessage.value = 'Esta senha já apareceu em listas conhecidas. Escolha outra ou use mesmo assim.'
    } else {
      passwordMessage.value = messageFor(error)
    }
  } finally {
    busy.value = false
  }
}

// Clear the risk acknowledgement whenever the new password changes.
function onNewPasswordInput() {
  passwordRisk.value = false
  acceptPasswordRisk.value = false
}

onMounted(loadSnapshot)
</script>

<template>
  <main class="security-page" aria-labelledby="security-title">
    <h1 id="security-title">Segurança da conta</h1>

    <p v-if="loadError" role="alert" data-testid="load-error">{{ loadError }}</p>
    <p v-if="actionMessage" role="status" data-testid="action-message">{{ actionMessage }}</p>

    <section aria-labelledby="sessions-title">
      <h2 id="sessions-title">Sessões ativas</h2>
      <ul v-if="snapshot" data-testid="session-list">
        <li v-for="s in snapshot.sessions" :key="s.id" :data-testid="`session-${s.id}`">
          <span>{{ s.browserFamily }} · {{ s.osFamily }} · {{ s.deviceClass }}</span>
          <span v-if="s.current" data-testid="current-marker"> (este dispositivo)</span>
          <button
            v-else
            type="button"
            :disabled="busy"
            :data-testid="`revoke-${s.id}`"
            @click="revokeSession(s.id)"
          >Encerrar esta sessão</button>
        </li>
      </ul>
      <button type="button" data-testid="logout-all" :disabled="busy" @click="logoutEverywhere">
        Encerrar todas as sessões
      </button>
    </section>

    <section v-if="snapshot && snapshot.events.length" aria-labelledby="events-title">
      <h2 id="events-title">Atividade recente de segurança</h2>
      <ul data-testid="event-list">
        <li v-for="e in snapshot.events" :key="e.id">{{ e.type }} — {{ new Date(e.occurredAt).toLocaleString() }}</li>
      </ul>
    </section>

    <section aria-labelledby="password-title">
      <h2 id="password-title">Alterar senha</h2>
      <form data-testid="password-form" @submit.prevent="submitPasswordChange">
        <label for="current-password">Senha atual</label>
        <input id="current-password" v-model="currentPassword" type="password" autocomplete="current-password" required />
        <label for="new-password">Nova senha</label>
        <input id="new-password" v-model="newPassword" type="password" autocomplete="new-password" required @input="onNewPasswordInput" />
        <p v-if="passwordMessage" role="status" data-testid="password-message">{{ passwordMessage }}</p>
        <div v-if="passwordRisk" data-testid="password-risk">
          <button type="button" :disabled="busy" @click="onNewPasswordInput">Escolher outra senha</button>
          <button type="button" :disabled="busy" data-testid="accept-risk" @click="() => { acceptPasswordRisk = true; submitPasswordChange() }">Usar mesmo assim</button>
        </div>
        <button type="submit" :disabled="busy" data-testid="submit-password">Alterar senha</button>
      </form>
    </section>

    <div v-if="stepUpOpen" role="dialog" aria-modal="true" aria-labelledby="stepup-title" data-testid="stepup-dialog">
      <h2 id="stepup-title">Confirme sua identidade</h2>
      <label for="stepup-password">Senha atual</label>
      <input id="stepup-password" v-model="stepUpPassword" type="password" autocomplete="current-password" />
      <button type="button" :disabled="busy" data-testid="stepup-confirm" @click="confirmStepUp">Confirmar</button>
      <button type="button" :disabled="busy" data-testid="stepup-cancel" @click="cancelStepUp">Cancelar</button>
    </div>
  </main>
</template>
