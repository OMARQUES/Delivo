import { describe, expect, it, vi } from 'vitest'
import firebasePackage from 'firebase/package.json'
import source from '../../public/firebase-messaging-sw.js?raw'

describe('Firebase messaging service worker', () => {
  it('uses installed version, data-only copy and safe click navigation', async () => {
    type ClickEvent = {
      notification: { close: () => void; data?: { path?: string } }
      waitUntil: (promise: Promise<void>) => void
    }
    const calls: string[] = []
    let background: ((payload: { data?: Record<string, string> }) => void) | undefined
    let click: ((event: ClickEvent) => void) | undefined
    const existing = { url: 'https://app.test/other', navigate: vi.fn(async () => undefined), focus: vi.fn(async () => undefined) }
    const scope = {
      location: { search: '?apiKey=a&projectId=p&messagingSenderId=s&appId=i', origin: 'https://app.test' },
      registration: { showNotification: vi.fn(async () => undefined), getNotifications: vi.fn(async () => []) },
      clients: { matchAll: vi.fn(async () => [existing]), openWindow: vi.fn(async () => undefined) },
      addEventListener: vi.fn((name: string, handler: (event: ClickEvent) => void) => {
        calls.push(`listener:${name}`)
        if (name === 'notificationclick') click = handler
      }),
    }
    const firebase = {
      initializeApp: vi.fn(),
      messaging: vi.fn(() => ({ onBackgroundMessage: (handler: typeof background) => { background = handler } })),
    }
    const importScripts = vi.fn((url: string) => calls.push(`import:${url}`))
    new Function('self', 'firebase', 'importScripts', 'URLSearchParams', 'URL', source)(
      scope, firebase, importScripts, URLSearchParams, URL,
    )
    expect(calls[0]).toBe('listener:notificationclick')
    expect(importScripts).toHaveBeenCalledTimes(2)
    expect(importScripts.mock.calls.every(([url]) => String(url).includes(`/${firebasePackage.version}/`))).toBe(true)

    const orderId = '123e4567-e89b-42d3-a456-426614174000'
    background?.({ data: {
      version: '1', kind: 'ORDER_CANCELLED', mode: 'VISIBLE', urgency: 'high', topic: 'driver-deliveries',
      referenceKind: 'ORDER', referenceId: orderId, orderId, reasonCode: 'STORE_DECISION',
      requiresReturn: 'true', tag: `driver-delivery:ORDER:${orderId}`, path: '/entregas',
    } })
    expect(scope.registration.showNotification).toHaveBeenCalledTimes(1)
    expect(scope.registration.showNotification).toHaveBeenCalledWith(
      'Pedido cancelado',
      expect.objectContaining({ data: { path: '/entregas' } }),
    )

    let pending: Promise<void> | undefined
    const notification = { close: vi.fn(), data: { path: '/entregas' } }
    click?.({ notification, waitUntil: (promise: Promise<void>) => { pending = promise } })
    await pending
    expect(notification.close).toHaveBeenCalled()
    expect(existing.navigate).toHaveBeenCalledWith('https://app.test/entregas')
    expect(existing.focus).toHaveBeenCalled()

    click?.({ notification: { close: vi.fn(), data: { path: 'https://evil.test' } }, waitUntil: vi.fn() })
    expect(scope.clients.openWindow).not.toHaveBeenCalled()
  })

  it('closes the exact offer notification on invalidation without showing a replacement', async () => {
    let background: ((payload: { data?: Record<string, string> }) => void) | undefined
    const orderId = '123e4567-e89b-42d3-a456-426614174000'
    const stale = { tag: `driver-offer:ORDER:${orderId}`, close: vi.fn() }
    const scope = {
      location: { search: '?apiKey=a&projectId=p&messagingSenderId=s&appId=i', origin: 'https://app.test' },
      registration: { showNotification: vi.fn(), getNotifications: vi.fn(async () => [stale]) },
      clients: { matchAll: vi.fn(async () => []), openWindow: vi.fn() }, addEventListener: vi.fn(),
    }
    const firebase = { initializeApp: vi.fn(), messaging: vi.fn(() => ({ onBackgroundMessage: (handler: typeof background) => { background = handler } })) }
    new Function('self', 'firebase', 'importScripts', 'URLSearchParams', 'URL', source)(scope, firebase, vi.fn(), URLSearchParams, URL)
    background?.({ data: {
      version: '1', kind: 'DRIVER_OFFER_INVALIDATED', mode: 'INVALIDATE', urgency: 'normal', topic: 'driver-offers',
      referenceKind: 'ORDER', referenceId: orderId, orderId, reasonCode: 'ACCEPTED', requiresReturn: 'false',
      path: '/', tag: `driver-offer:ORDER:${orderId}`,
    } })
    await vi.waitFor(() => expect(stale.close).toHaveBeenCalledOnce())
    expect(scope.registration.showNotification).not.toHaveBeenCalled()
  })
})
