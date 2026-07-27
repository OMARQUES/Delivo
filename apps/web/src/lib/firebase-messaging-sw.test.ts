import { describe, expect, it, vi } from 'vitest'
import firebasePackage from 'firebase/package.json'
import source from '../../public/firebase-messaging-sw.js?raw'

const orderId = '123e4567-e89b-42d3-a456-426614174000'
const jobId = '223e4567-e89b-42d3-a456-426614174000'

function payload(overrides: Record<string, string> = {}) {
  return {
    version: '1',
    kind: 'PAYMENT_APPROVED',
    mode: 'VISIBLE',
    urgency: 'normal',
    topic: 'customer-orders',
    referenceKind: 'ORDER',
    referenceId: orderId,
    orderId,
    reasonCode: 'NONE',
    requiresReturn: 'false',
    path: `/pedido/${orderId}`,
    tag: `customer-order:ORDER:${orderId}`,
    ...overrides,
  }
}

function harness() {
  type ClickEvent = {
    notification: { close: () => void; data?: { path?: string } }
    waitUntil: (promise: Promise<void>) => void
  }
  const calls: string[] = []
  let background: ((payload: { data?: Record<string, string> }) => void) | undefined
  let click: ((event: ClickEvent) => void) | undefined
  const existing = {
    url: 'https://app.test/other',
    navigate: vi.fn(async () => undefined),
    focus: vi.fn(async () => undefined),
  }
  const stale = { tag: `driver-offer:JOB:${jobId}`, close: vi.fn() }
  const scope = {
    location: { search: '?apiKey=a&projectId=p&messagingSenderId=s&appId=i', origin: 'https://app.test' },
    registration: {
      showNotification: vi.fn<(title: string, options: { tag?: string }) => Promise<void>>(async () => undefined),
      getNotifications: vi.fn(async () => [stale]),
    },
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
  return { background, click, scope, existing, stale, importScripts, calls }
}

describe('Firebase messaging service worker', () => {
  it('uses the installed Firebase version and renders visible copy only from its catalog', () => {
    const { background, scope, importScripts, calls } = harness()
    expect(calls[0]).toBe('listener:notificationclick')
    expect(importScripts).toHaveBeenCalledTimes(2)
    expect(importScripts.mock.calls.every(([url]) => String(url).includes(`/${firebasePackage.version}/`))).toBe(true)

    background?.({ data: payload() })
    expect(scope.registration.showNotification).toHaveBeenCalledWith(
      'Pagamento aprovado',
      expect.objectContaining({
        body: 'Seu pedido foi liberado para a loja.',
        tag: `customer-order:ORDER:${orderId}`,
        data: { path: `/pedido/${orderId}` },
      }),
    )
  })

  it('ignores silent, unknown, malformed and unsafe-path messages', () => {
    const { background, scope } = harness()
    background?.({ data: payload({ kind: 'ORDER_PREPARING', mode: 'SILENT' }) })
    background?.({ data: payload({ kind: 'NOT_REAL' }) })
    background?.({ data: payload({ orderId: 'bad', path: '/pedido/bad' }) })
    background?.({ data: payload({ path: 'https://evil.test' }) })
    expect(scope.registration.showNotification).not.toHaveBeenCalled()
  })

  it('closes an exact tag for invalidation and never displays it', async () => {
    const { background, scope, stale } = harness()
    background?.({ data: payload({
      kind: 'DRIVER_OFFER_INVALIDATED',
      mode: 'INVALIDATE',
      topic: 'driver-offers',
      path: '/',
      referenceKind: 'JOB',
      referenceId: jobId,
      orderId: '',
      tag: `driver-offer:JOB:${jobId}`,
    }) })
    await vi.waitFor(() => expect(stale.close).toHaveBeenCalledOnce())
    expect(scope.registration.showNotification).not.toHaveBeenCalled()
  })

  it('keeps duplicate visible messages on one replacement tag', () => {
    const { background, scope } = harness()
    background?.({ data: payload() })
    background?.({ data: payload() })
    expect(scope.registration.showNotification).toHaveBeenCalledTimes(2)
    expect(scope.registration.showNotification.mock.calls.map((call) => call[1]?.tag))
      .toEqual([`customer-order:ORDER:${orderId}`, `customer-order:ORDER:${orderId}`])
  })

  it('focuses or opens only same-origin allowlisted routes', async () => {
    const { click, scope, existing } = harness()
    let pending: Promise<void> | undefined
    const notification = { close: vi.fn(), data: { path: `/pedido/${orderId}` } }
    click?.({ notification, waitUntil: (promise) => { pending = promise } })
    await pending
    expect(notification.close).toHaveBeenCalled()
    expect(existing.navigate).toHaveBeenCalledWith(`https://app.test/pedido/${orderId}`)
    expect(existing.focus).toHaveBeenCalled()

    click?.({ notification: { close: vi.fn(), data: { path: 'https://evil.test' } }, waitUntil: vi.fn() })
    expect(scope.clients.openWindow).not.toHaveBeenCalled()
  })
})
