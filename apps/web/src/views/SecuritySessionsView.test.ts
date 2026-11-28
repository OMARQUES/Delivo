import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import SecuritySessionsView from './SecuritySessionsView.vue'

vi.mock('../lib/push', () => ({
  disableAllWebPushRegistrations: vi.fn(async () => undefined),
  refreshWebPushForRole: vi.fn(async () => undefined),
}))

const iso = () => new Date().toISOString()
const currentId = '11111111-1111-4111-8111-111111111111'
const otherId = '22222222-2222-4222-8222-222222222222'

function summary(id: string, current: boolean) {
  return {
    id, current, clientKind: 'WEB', browserFamily: 'CHROME', osFamily: 'WINDOWS', deviceClass: 'DESKTOP',
    authenticatedAt: iso(), createdAt: iso(), lastActivityAt: iso(), absoluteExpiresAt: iso(),
  }
}
const snapshot = {
  sessions: [summary(currentId, true), summary(otherId, false)],
  events: [{ id: '33333333-3333-4333-8333-333333333333', type: 'SESSION_CREATED', occurredAt: iso() }],
  recentAuthenticationUntil: iso(),
}

type Handler = (init: RequestInit) => { status: number; body: unknown }
let routes: Record<string, Handler>

function installFetch() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://localhost')
    // The client targets the same-origin `/api` gateway; strip that prefix like the gateway does.
    const pathname = url.pathname.replace(/^\/api/, '')
    const key = `${(init.method ?? 'GET').toUpperCase()} ${pathname}`
    const match = routes[key] ?? routes[`* ${pathname}`]
    if (!match) return new Response(JSON.stringify({ error: 'unrouted' }), { status: 500 })
    const { status, body } = match(init)
    return new Response(body === null ? null : JSON.stringify(body), { status })
  }))
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.restoreAllMocks()
  vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-delivery-web-csrf=CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC')
  routes = { 'GET /auth/security': () => ({ status: 200, body: snapshot }) }
  installFetch()
})

describe('SecuritySessionsView', () => {
  it('lists sessions, marks the current one, and hides revoke on it', async () => {
    const wrapper = mount(SecuritySessionsView)
    await flushPromises()
    expect(wrapper.find(`[data-testid="session-${currentId}"] [data-testid="current-marker"]`).exists()).toBe(true)
    expect(wrapper.find(`[data-testid="revoke-${currentId}"]`).exists()).toBe(false)
    expect(wrapper.find(`[data-testid="revoke-${otherId}"]`).exists()).toBe(true)
  })

  it('revokes another session with recent auth (no step-up prompt)', async () => {
    routes['DELETE /auth/sessions/' + otherId] = () => ({ status: 204, body: null })
    const wrapper = mount(SecuritySessionsView)
    await flushPromises()
    await wrapper.find(`[data-testid="revoke-${otherId}"]`).trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="stepup-dialog"]').exists()).toBe(false)
    const called = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
      .some(([input, init]) => new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '') === `/auth/sessions/${otherId}` && init?.method === 'DELETE')
    expect(called).toBe(true)
  })

  it('opens a step-up prompt on 428, then retries with the grant', async () => {
    let revokeCalls = 0
    routes['DELETE /auth/sessions/' + otherId] = () => {
      revokeCalls += 1
      return revokeCalls === 1 ? { status: 428, body: { code: 'RECENT_AUTH_REQUIRED' } } : { status: 204, body: null }
    }
    routes['POST /auth/step-up'] = () => ({ status: 200, body: { stepUpToken: 'grant-token', expiresAt: iso(), purpose: 'SESSION_REVOKE' } })
    const wrapper = mount(SecuritySessionsView)
    await flushPromises()
    await wrapper.find(`[data-testid="revoke-${otherId}"]`).trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="stepup-dialog"]').exists()).toBe(true)

    await wrapper.find('#stepup-password').setValue('senha-atual')
    await wrapper.find('[data-testid="stepup-confirm"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="stepup-dialog"]').exists()).toBe(false)
    expect(revokeCalls).toBe(2)
    // The retry carried the grant header.
    const retried = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
      .find(([input, init]) => new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '') === `/auth/sessions/${otherId}`
        && init?.method === 'DELETE' && new Headers(init?.headers).get('X-Session-Step-Up') === 'grant-token')
    expect(retried).toBeTruthy()
  })

  it('changes password and shows a dismissible risk warning on 409', async () => {
    let attempts = 0
    routes['POST /auth/password/change'] = () => {
      attempts += 1
      return attempts === 1
        ? { status: 409, body: { code: 'PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED', error: 'risk' } }
        : { status: 200, body: { user: { id: 'u', name: 'A', role: 'CUSTOMER', status: 'ACTIVE', phone: null, email: 'a@b.co' }, accessToken: 'acc', accessExpiresAt: iso() } }
    }
    const wrapper = mount(SecuritySessionsView)
    await flushPromises()
    await wrapper.find('#current-password').setValue('senha-atual')
    await wrapper.find('#new-password').setValue('nova-senha-conhecida')
    await wrapper.find('[data-testid="password-form"]').trigger('submit.prevent')
    await flushPromises()
    expect(wrapper.find('[data-testid="password-risk"]').exists()).toBe(true)
    await wrapper.find('[data-testid="accept-risk"]').trigger('click')
    await flushPromises()
    expect(attempts).toBe(2)
    expect(wrapper.find('[data-testid="password-message"]').text()).toContain('Senha alterada')
  })
})
