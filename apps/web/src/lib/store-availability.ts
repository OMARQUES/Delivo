import { ref } from 'vue'
import { api } from './api'

type StoreAvailabilityResponse = { isPaused: boolean }

const isPaused = ref<boolean | null>(null)
const saving = ref(false)
const error = ref('')

/**
 * Loads the Store availability into shared session state. The persistent Store
 * layout owns this call and mounts once per session, so child route changes reuse
 * the shared value instead of re-calling `/store/me`.
 */
async function refresh(): Promise<void> {
  const store = await api<StoreAvailabilityResponse>('/store/me')
  isPaused.value = store.isPaused
}

function sync(value: boolean): void {
  isPaused.value = value
}

async function setPaused(next: boolean): Promise<boolean> {
  if (saving.value) return false
  const previous = isPaused.value
  saving.value = true
  error.value = ''
  isPaused.value = next
  try {
    const store = await api<StoreAvailabilityResponse>('/store/me', {
      method: 'PATCH',
      body: JSON.stringify({ isPaused: next }),
    })
    isPaused.value = store.isPaused
    return true
  } catch {
    isPaused.value = previous
    error.value = 'Não foi possível atualizar o recebimento de pedidos.'
    return false
  } finally {
    saving.value = false
  }
}

export const storeAvailability = { isPaused, saving, error, refresh, sync, setPaused }
