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
export type WebPushAudience = 'CUSTOMER' | 'STORE'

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
}

let runtimePromise: Promise<Runtime> | null = null
const lifecycleInstances = new Map<WebPushAudience, PushLifecycle>()
const lifecyclePromises = new Map<WebPushAudience, Promise<PushLifecycle>>()
/** Health observers registered before the (firebase-loading) lifecycle exists. */
const pendingHealthAttachers = new Map<WebPushAudience, Set<(instance: PushLifecycle) => void>>()
let activeAudience: WebPushAudience | null = null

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
      const attachers = pendingHealthAttachers.get(audience)
      if (attachers) {
        pendingHealthAttachers.delete(audience)
        for (const attach of attachers) attach(created)
      }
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
      if (!pushConfigured()) return 'off'
      activateAudience(audience)
      return (await lifecycle(audience)).prepare()
    },
    enable: () => {
      if (!pushConfigured()) return Promise.resolve('off')
      if (!supported()) return Promise.resolve('unsupported')
      activateAudience(audience)
      const permission = Notification.permission
      let permissionPromise: Promise<NotificationPermission>
      try {
        permissionPromise = permission === 'default'
          ? Notification.requestPermission()
          : Promise.resolve(permission)
      } catch {
        return Promise.resolve('registration-failed')
      }
      return lifecycle(audience).then((instance) => instance.activateFromGesture(permissionPromise))
    },
    refresh: async () => {
      if (!pushConfigured()) return 'off'
      activateAudience(audience)
      return (await lifecycle(audience)).refreshGranted()
    },
    disable: async () => {
      const instance = await lifecycle(audience)
      await instance.disable()
      if (activeAudience === audience) activeAudience = null
    },
    stopForeground: () => {
      lifecycleInstances.get(audience)?.stopForeground()
      if (activeAudience === audience) activeAudience = null
    },
    health: () => lifecycleInstances.get(audience)?.getHealth() ?? 'unknown',
    subscribeHealth: (listener) => {
      const existing = lifecycleInstances.get(audience)
      if (existing) return existing.subscribeHealth(listener)
      // Observe without forcing lazy (firebase-loading) lifecycle creation.
      let inner: (() => void) | undefined
      let active = true
      const attach = (instance: PushLifecycle) => { if (active) inner = instance.subscribeHealth(listener) }
      const attachers = pendingHealthAttachers.get(audience) ?? new Set()
      attachers.add(attach)
      pendingHealthAttachers.set(audience, attachers)
      listener('unknown')
      return () => {
        active = false
        pendingHealthAttachers.get(audience)?.delete(attach)
        inner?.()
      }
    },
  }
  controllers.set(audience, controller)
  return controller
}

export async function disableAllWebPushRegistrations(): Promise<void> {
  await Promise.allSettled([
    webPushFor('CUSTOMER').disable(),
    webPushFor('STORE').disable(),
  ])
}

export const preparePush = () => webPushFor('STORE').prepare()
export const enablePush = () => webPushFor('STORE').enable()
export const refreshPushRegistration = () => webPushFor('STORE').refresh()
export const disablePushRegistration = () => webPushFor('STORE').disable()
export const stopPushForegroundListener = () => webPushFor('STORE').stopForeground()
