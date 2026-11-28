import {
  createPushLifecycle,
  parsePushEventData,
  PUSH_EVENT_CATALOG,
  type PushHealthState,
  type PushLifecycle,
  type PushLifecycleDependencies,
  type PushLifecycleResult,
  type PushReadiness,
} from '@delivery/shared'
import { api } from './api'

export type { PushHealthState, PushLifecycleResult, PushReadiness }
export type WebPushAudience = 'CUSTOMER' | 'STORE' | 'ADMIN'

type Runtime = {
  messaging: import('firebase/messaging').Messaging
  isSupported: typeof import('firebase/messaging').isSupported
  register: typeof import('firebase/messaging').register
  unregister: typeof import('firebase/messaging').unregister
  onRegistered: typeof import('firebase/messaging').onRegistered
  onUnregistered: typeof import('firebase/messaging').onUnregistered
  onMessage: typeof import('firebase/messaging').onMessage
}

type WebPushController = {
  prepare: () => Promise<PushReadiness>
  enable: () => Promise<PushLifecycleResult>
  refresh: () => Promise<PushLifecycleResult>
  disable: () => Promise<void>
  stopForeground: () => void
  health: () => PushHealthState
  subscribeHealth: (listener: (state: PushHealthState) => void) => () => void
}

const AUDIENCE = {
  CUSTOMER: {
    client: 'CUSTOMER_WEB' as const,
    installationKey: 'delivery.push.installation.web.customer',
  },
  STORE: {
    client: 'STORE_WEB' as const,
    installationKey: 'delivery.push.installation.web.store',
  },
  // FLOW-COMMS-01: ADMIN support uses the existing Firebase Web App as a distinct logical client.
  ADMIN: {
    client: 'ADMIN_WEB' as const,
    installationKey: 'delivery.push.installation.web.admin',
  },
}

let runtimePromise: Promise<Runtime> | null = null
const lifecycleInstances = new Map<WebPushAudience, PushLifecycle>()
const lifecyclePromises = new Map<WebPushAudience, Promise<PushLifecycle>>()
let activeAudience: WebPushAudience | null = null

// Single observable Push-health surface per audience. The lifecycle (when created)
// feeds it its registration/subscription-loss health; the controller feeds it the
// terminal short-circuit results (unconfigured/unsupported/denied) that occur before
// any lifecycle exists. `unknown` therefore survives only during preparation/registration.
const audienceHealth = new Map<WebPushAudience, PushHealthState>()
const audienceHealthListeners = new Map<WebPushAudience, Set<(state: PushHealthState) => void>>()

function currentHealth(audience: WebPushAudience): PushHealthState {
  return audienceHealth.get(audience) ?? 'unknown'
}
function publishHealth(audience: WebPushAudience, state: PushHealthState): void {
  if (currentHealth(audience) === state) return
  audienceHealth.set(audience, state)
  for (const listener of [...(audienceHealthListeners.get(audience) ?? [])]) {
    try { listener(state) } catch { /* listener isolation */ }
  }
}
function publishResultHealth(audience: WebPushAudience, result: PushLifecycleResult): void {
  publishHealth(audience, result === 'ok' ? 'healthy' : 'unhealthy')
}
function publishReadinessHealth(audience: WebPushAudience, readiness: PushReadiness): void {
  // 'ready' means still preparing — health stays as-is until a registration result.
  if (readiness !== 'ready') publishHealth(audience, 'unhealthy')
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

function supported(): boolean {
  return typeof window !== 'undefined'
    && 'Notification' in window
    && typeof navigator !== 'undefined'
    && 'serviceWorker' in navigator
}

function installationId(audience: WebPushAudience, create = true): string | null {
  const key = AUDIENCE[audience].installationKey
  const current = localStorage.getItem(key)
  if (current || !create) return current
  const created = crypto.randomUUID()
  localStorage.setItem(key, created)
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

async function createDependencies(audience: WebPushAudience): Promise<PushLifecycleDependencies<
  ServiceWorkerRegistration,
  import('firebase/messaging').MessagePayload
>> {
  const config = values()
  const current = await runtime()
  const registration = AUDIENCE[audience]
  return {
    configured: pushConfigured,
    browserSupported: supported,
    firebaseSupported: () => current.isSupported(),
    permission: () => Notification.permission,
    requestPermission: () => Notification.requestPermission(),
    registerWorker: () => navigator.serviceWorker.register(workerUrl(config)),
    getSubscription: async (workerRegistration) => {
      const subscription = await workerRegistration.pushManager.getSubscription()
      if (!subscription) return null
      const key = subscription.options.applicationServerKey
      return {
        applicationServerKey: key ? new Uint8Array(key) : null,
        unsubscribe: () => subscription.unsubscribe(),
      }
    },
    vapidKey: () => decodeVapidKey(config.vapidKey),
    firebaseRegister: (workerRegistration) => current.register(current.messaging, {
      vapidKey: config.vapidKey,
      serviceWorkerRegistration: workerRegistration,
    }),
    firebaseUnregister: () => current.unregister(current.messaging),
    onRegistered: (callback) => current.onRegistered(current.messaging, callback),
    onUnregistered: (callback) => current.onUnregistered(current.messaging, callback),
    onForeground: (callback) => current.onMessage(current.messaging, callback),
    registerBackend: async (fid) => {
      const id = installationId(audience)
      if (!id) throw new Error('installation unavailable')
      await api('/me/push-devices', {
        method: 'POST',
        body: JSON.stringify({ installationId: id, client: registration.client, fid }),
      })
    },
    unregisterBackend: async () => {
      const id = installationId(audience, false)
      if (id) await api(`/me/push-devices/${encodeURIComponent(id)}`, { method: 'DELETE' })
    },
    handleForeground: (message) => {
      const parsed = parsePushEventData(message.data)
      if (!parsed || !PUSH_EVENT_CATALOG[parsed.kind].policies[registration.client]) return
      window.dispatchEvent(new CustomEvent('delivery:push', { detail: parsed }))
    },
  }
}

async function lifecycle(audience: WebPushAudience): Promise<PushLifecycle> {
  const existing = lifecycleInstances.get(audience)
  if (existing) return existing
  let pending = lifecyclePromises.get(audience)
  if (!pending) {
    pending = createDependencies(audience).then((dependencies) => {
      const created = createPushLifecycle(dependencies)
      lifecycleInstances.set(audience, created)
      // Forward the lifecycle's health (registration result + subscription loss) into
      // the single audience hub. Emits current immediately, so it never regresses to
      // an unknown that would hide a prior terminal short-circuit.
      created.subscribeHealth((state) => {
        if (state !== 'unknown') publishHealth(audience, state)
      })
      return created
    })
    lifecyclePromises.set(audience, pending)
  }
  return pending
}

function activateAudience(audience: WebPushAudience): void {
  if (activeAudience && activeAudience !== audience) lifecycleInstances.get(activeAudience)?.stopForeground()
  activeAudience = audience
}

const controllers = new Map<WebPushAudience, WebPushController>()

export function webPushFor(audience: WebPushAudience): WebPushController {
  const existing = controllers.get(audience)
  if (existing) return existing
  const controller: WebPushController = {
    prepare: async () => {
      // Unconfigured Push is a terminal 'off' — publish unhealthy so the fallback runs.
      if (!pushConfigured()) { publishHealth(audience, 'unhealthy'); return 'off' }
      if (!supported()) { publishHealth(audience, 'unhealthy'); return 'unsupported' }
      activateAudience(audience)
      const readiness = await (await lifecycle(audience)).prepare()
      publishReadinessHealth(audience, readiness)
      return readiness
    },
    enable: async () => {
      if (!pushConfigured()) { publishHealth(audience, 'unhealthy'); return 'off' }
      if (!supported()) { publishHealth(audience, 'unhealthy'); return 'unsupported' }
      activateAudience(audience)
      const permission = Notification.permission
      let permissionPromise: Promise<NotificationPermission>
      try {
        permissionPromise = permission === 'default'
          ? Notification.requestPermission()
          : Promise.resolve(permission)
      } catch {
        publishHealth(audience, 'unhealthy')
        return 'registration-failed'
      }
      const result = await (await lifecycle(audience)).activateFromGesture(permissionPromise)
      publishResultHealth(audience, result)
      return result
    },
    refresh: async () => {
      if (!pushConfigured()) { publishHealth(audience, 'unhealthy'); return 'off' }
      if (!supported()) { publishHealth(audience, 'unhealthy'); return 'unsupported' }
      activateAudience(audience)
      const result = await (await lifecycle(audience)).refreshGranted()
      publishResultHealth(audience, result)
      return result
    },
    disable: async () => {
      const instance = await lifecycle(audience)
      await instance.disable()
      publishHealth(audience, 'unhealthy')
      if (activeAudience === audience) activeAudience = null
    },
    stopForeground: () => {
      lifecycleInstances.get(audience)?.stopForeground()
      if (activeAudience === audience) activeAudience = null
    },
    health: () => currentHealth(audience),
    subscribeHealth: (listener) => {
      // Observe the single audience hub without forcing lazy (firebase-loading)
      // lifecycle creation. The hub already carries any terminal short-circuit state.
      const listeners = audienceHealthListeners.get(audience) ?? new Set()
      listeners.add(listener)
      audienceHealthListeners.set(audience, listeners)
      listener(currentHealth(audience))
      return () => { audienceHealthListeners.get(audience)?.delete(listener) }
    },
  }
  controllers.set(audience, controller)
  return controller
}

export async function disableAllWebPushRegistrations(): Promise<void> {
  await Promise.allSettled([
    webPushFor('CUSTOMER').disable(),
    webPushFor('STORE').disable(),
    webPushFor('ADMIN').disable(),
  ])
}

const ROLE_AUDIENCE: Record<'CUSTOMER' | 'STORE' | 'ADMIN' | 'DRIVER', WebPushAudience | null> = {
  CUSTOMER: 'CUSTOMER', STORE: 'STORE', ADMIN: 'ADMIN', DRIVER: null,
}

/**
 * SEC-SESSIONS-01: after an authenticated password change the backend revokes every
 * session (including the current Push binding) and creates a replacement. Re-register the
 * current installation under the new session so security alerts keep reaching this device.
 * A no-op when Push is off/denied for the audience.
 */
export async function refreshWebPushForRole(role: 'CUSTOMER' | 'STORE' | 'ADMIN' | 'DRIVER'): Promise<void> {
  const audience = ROLE_AUDIENCE[role]
  if (!audience) return
  await webPushFor(audience).refresh()
}

export const preparePush = () => webPushFor('STORE').prepare()
export const enablePush = () => webPushFor('STORE').enable()
export const refreshPushRegistration = () => webPushFor('STORE').refresh()
export const disablePushRegistration = () => webPushFor('STORE').disable()
export const stopPushForegroundListener = () => webPushFor('STORE').stopForeground()
