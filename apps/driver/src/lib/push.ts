import { api } from './api'

export type PushLifecycleResult = 'ok' | 'denied' | 'unsupported' | 'off'

const INSTALLATION_KEY = 'delivery.push.installation.driver'
let runtimePromise: Promise<PushRuntime> | null = null
let observers: Array<() => void> = []

type PushRuntime = {
  messaging: import('firebase/messaging').Messaging
  register: typeof import('firebase/messaging').register
  unregister: typeof import('firebase/messaging').unregister
  onRegistered: typeof import('firebase/messaging').onRegistered
  onUnregistered: typeof import('firebase/messaging').onUnregistered
  onMessage: typeof import('firebase/messaging').onMessage
}
const values = () => ({
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY?.trim() ?? '',
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID?.trim() ?? '',
  messagingSenderId: import.meta.env.VITE_FIREBASE_SENDER_ID?.trim() ?? '',
  appId: import.meta.env.VITE_FIREBASE_APP_ID?.trim() ?? '',
  vapidKey: import.meta.env.VITE_FIREBASE_VAPID_KEY?.trim() ?? '',
})

export function pushConfigured(): boolean {
  return Object.values(values()).every(Boolean)
}

function supported() {
  return typeof window !== 'undefined'
    && 'Notification' in window
    && typeof navigator !== 'undefined'
    && 'serviceWorker' in navigator
}

function installationId(create = true): string | null {
  const current = localStorage.getItem(INSTALLATION_KEY)
  if (current || !create) return current
  const created = crypto.randomUUID()
  localStorage.setItem(INSTALLATION_KEY, created)
  return created
}

function workerUrl(config: ReturnType<typeof values>) {
  return `/firebase-messaging-sw.js?${new URLSearchParams({
    apiKey: config.apiKey,
    projectId: config.projectId,
    messagingSenderId: config.messagingSenderId,
    appId: config.appId,
  }).toString()}`
}

function decodeVapidKey(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0))
}

function matchesVapidKey(subscription: PushSubscription, configuredKey: string): boolean {
  const current = subscription.options.applicationServerKey
  if (!current) return false
  const actual = new Uint8Array(current)
  const expected = decodeVapidKey(configuredKey)
  return actual.length === expected.length && actual.every((value, index) => value === expected[index])
}

async function removeSubscriptionFromPreviousVapid(
  current: PushRuntime,
  registration: ServiceWorkerRegistration,
  configuredKey: string,
) {
  const subscription = await registration.pushManager?.getSubscription()
  if (!subscription || matchesVapidKey(subscription, configuredKey)) return

  await current.unregister(current.messaging).catch(() => undefined)
  await subscription.unsubscribe()
}

async function runtime(): Promise<PushRuntime> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const config = values()
      const { initializeApp } = await import('firebase/app')
      const messagingModule = await import('firebase/messaging')
      const app = initializeApp(config)
      return {
        messaging: messagingModule.getMessaging(app),
        register: messagingModule.register,
        unregister: messagingModule.unregister,
        onRegistered: messagingModule.onRegistered,
        onUnregistered: messagingModule.onUnregistered,
        onMessage: messagingModule.onMessage,
      }
    })()
  }
  return runtimePromise
}

async function deleteBackendInstallation() {
  const id = installationId(false)
  if (id) await api(`/me/push-devices/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export function stopPushForegroundListener(): void {
  for (const unsubscribe of observers.splice(0)) {
    try { unsubscribe() } catch { /* observer already closed */ }
  }
}

async function registerCurrent(): Promise<PushLifecycleResult> {
  const config = values()
  const current = await runtime()
  const registration = await navigator.serviceWorker.register(workerUrl(config))
  stopPushForegroundListener()
  observers = [
    current.onRegistered(current.messaging, (fid) => {
      const id = installationId()
      if (id) void api('/me/push-devices', {
        method: 'POST',
        body: JSON.stringify({ installationId: id, client: 'DRIVER_WEB', fid }),
      }).catch(() => undefined)
    }),
    current.onUnregistered(current.messaging, () => {
      void deleteBackendInstallation().catch(() => undefined)
    }),
    current.onMessage(current.messaging, (message) => {
      if (message.data?.kind === 'DRIVER_OFFER') {
        window.dispatchEvent(new CustomEvent('delivery:driver-offer', { detail: message.data }))
      } else if (message.data?.kind === 'ORDER_CANCELLED') {
        window.dispatchEvent(new CustomEvent('delivery:order-cancelled', { detail: message.data }))
      }
      try {
        const context = new AudioContext()
        const oscillator = context.createOscillator()
        oscillator.frequency.value = 660
        oscillator.connect(context.destination)
        oscillator.start()
        setTimeout(() => {
          oscillator.stop()
          void context.close()
        }, 500)
      } catch {
        // Audio is an optional foreground hint.
      }
    }),
  ]
  await removeSubscriptionFromPreviousVapid(current, registration, config.vapidKey)
  await current.register(current.messaging, {
    vapidKey: config.vapidKey,
    serviceWorkerRegistration: registration,
  })
  return 'ok'
}

export async function enablePush(): Promise<PushLifecycleResult> {
  if (!pushConfigured()) return 'off'
  if (!supported()) return 'unsupported'
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') {
    if (permission === 'denied') await deleteBackendInstallation().catch(() => undefined)
    return 'denied'
  }
  return registerCurrent()
}

export async function refreshPushRegistration(): Promise<PushLifecycleResult> {
  if (!pushConfigured()) return 'off'
  if (!supported()) return 'unsupported'
  if (Notification.permission === 'denied') {
    await deleteBackendInstallation().catch(() => undefined)
    return 'denied'
  }
  if (Notification.permission !== 'granted') return 'off'
  return registerCurrent()
}

export async function disablePushRegistration(): Promise<void> {
  const backend = deleteBackendInstallation()
  const firebase = runtimePromise
    ? runtimePromise.then((current) => current.unregister(current.messaging))
    : Promise.resolve()
  await Promise.allSettled([backend, firebase])
  stopPushForegroundListener()
}
