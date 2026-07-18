import {
  createPushLifecycle,
  type PushLifecycle,
  type PushLifecycleDependencies,
  type PushLifecycleResult,
  type PushReadiness,
} from '@delivery/shared'
import { api } from './api'

export type { PushLifecycleResult, PushReadiness }

const INSTALLATION_KEY = 'delivery.push.installation.driver'

type Runtime = {
  messaging: import('firebase/messaging').Messaging
  isSupported: typeof import('firebase/messaging').isSupported
  register: typeof import('firebase/messaging').register
  unregister: typeof import('firebase/messaging').unregister
  onRegistered: typeof import('firebase/messaging').onRegistered
  onUnregistered: typeof import('firebase/messaging').onUnregistered
  onMessage: typeof import('firebase/messaging').onMessage
}

let runtimePromise: Promise<Runtime> | null = null
let lifecycleInstance: PushLifecycle | null = null
let lifecyclePromise: Promise<PushLifecycle> | null = null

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

function supported(): boolean {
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

function workerUrl(config: ReturnType<typeof values>): string {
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

async function runtime(): Promise<Runtime> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const config = values()
      const { initializeApp } = await import('firebase/app')
      const messaging = await import('firebase/messaging')
      return {
        messaging: messaging.getMessaging(initializeApp(config)),
        isSupported: messaging.isSupported,
        register: messaging.register,
        unregister: messaging.unregister,
        onRegistered: messaging.onRegistered,
        onUnregistered: messaging.onUnregistered,
        onMessage: messaging.onMessage,
      }
    })()
  }
  return runtimePromise
}

async function createDependencies(): Promise<PushLifecycleDependencies<
  ServiceWorkerRegistration,
  import('firebase/messaging').MessagePayload
>> {
  const config = values()
  const current = await runtime()
  return {
    configured: pushConfigured,
    browserSupported: supported,
    firebaseSupported: () => current.isSupported(),
    permission: () => Notification.permission,
    requestPermission: () => Notification.requestPermission(),
    registerWorker: () => navigator.serviceWorker.register(workerUrl(config)),
    getSubscription: async (registration) => {
      const subscription = await registration.pushManager.getSubscription()
      if (!subscription) return null
      const key = subscription.options.applicationServerKey
      return {
        applicationServerKey: key ? new Uint8Array(key) : null,
        unsubscribe: () => subscription.unsubscribe(),
      }
    },
    vapidKey: () => decodeVapidKey(config.vapidKey),
    firebaseRegister: (registration) => current.register(current.messaging, {
      vapidKey: config.vapidKey,
      serviceWorkerRegistration: registration,
    }),
    firebaseUnregister: () => current.unregister(current.messaging),
    onRegistered: (callback) => current.onRegistered(current.messaging, callback),
    onUnregistered: (callback) => current.onUnregistered(current.messaging, callback),
    onForeground: (callback) => current.onMessage(current.messaging, callback),
    registerBackend: async (fid) => {
      const id = installationId()
      if (!id) throw new Error('installation unavailable')
      await api('/me/push-devices', {
        method: 'POST',
        body: JSON.stringify({ installationId: id, client: 'DRIVER_WEB', fid }),
      })
    },
    unregisterBackend: async () => {
      const id = installationId(false)
      if (id) await api(`/me/push-devices/${encodeURIComponent(id)}`, { method: 'DELETE' })
    },
    handleForeground: (message) => {
      const kind = message.data?.kind
      if (kind === 'DRIVER_OFFER') {
        window.dispatchEvent(new CustomEvent('delivery:driver-offer', { detail: message.data }))
      } else if (kind === 'ORDER_CANCELLED') {
        window.dispatchEvent(new CustomEvent('delivery:order-cancelled', { detail: message.data }))
      } else {
        return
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
    },
  }
}

async function preparedLifecycle(): Promise<PushLifecycle> {
  if (lifecycleInstance) return lifecycleInstance
  if (!lifecyclePromise) {
    lifecyclePromise = createDependencies().then((dependencies) => {
      lifecycleInstance = createPushLifecycle(dependencies)
      return lifecycleInstance
    })
  }
  return lifecyclePromise
}

export async function preparePush(): Promise<PushReadiness> {
  if (!pushConfigured()) return 'off'
  return (await preparedLifecycle()).prepare()
}

export function enablePush(): Promise<PushLifecycleResult> {
  if (!pushConfigured()) return Promise.resolve('off')
  if (!supported()) return Promise.resolve('unsupported')
  const permission = Notification.permission
  let permissionPromise: Promise<NotificationPermission>
  try {
    permissionPromise = permission === 'default'
      ? Notification.requestPermission()
      : Promise.resolve(permission)
  } catch {
    return Promise.resolve('registration-failed')
  }
  return preparedLifecycle().then((lifecycle) => lifecycle.activateFromGesture(permissionPromise))
}

export async function refreshPushRegistration(): Promise<PushLifecycleResult> {
  if (!pushConfigured()) return 'off'
  return (await preparedLifecycle()).refreshGranted()
}

export async function disablePushRegistration(): Promise<void> {
  if (lifecycleInstance) await lifecycleInstance.disable()
}

export function stopPushForegroundListener(): void {
  lifecycleInstance?.stopForeground()
}
