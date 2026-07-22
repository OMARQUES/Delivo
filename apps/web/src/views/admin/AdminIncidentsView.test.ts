import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AdminIncidentDetailView from './AdminIncidentDetailView.vue'
import AdminIncidentsView from './AdminIncidentsView.vue'

const api = vi.hoisted(() => vi.fn())
const apiBlob = vi.hoisted(() => vi.fn())
vi.mock('../../lib/api', () => ({ api, apiBlob }))
vi.mock('vue-router', () => ({ useRoute: () => ({ params: { incidentId: 'incident-1' } }) }))

const incident = {
  id: 'incident-1', orderId: 'order-1', type: 'ITEM_MISSING', state: 'AWAITING_ADMIN',
  outcome: null, responsibility: null, privateNote: null, createdAt: '2026-07-22T12:00:00.000Z',
}

beforeEach(() => {
  api.mockReset()
  apiBlob.mockReset()
  vi.stubGlobal('confirm', vi.fn(() => true))
})

describe('ADMIN incident UI', () => {
  it('renders the bounded incident queue and links to detail', async () => {
    api.mockResolvedValue({ incidents: [incident] })
    const wrapper = mount(AdminIncidentsView, { global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } } })
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/admin/incidents?limit=100')
    expect(wrapper.text()).toContain('ITEM_MISSING · AWAITING_ADMIN')
  })

  it('submits only structured commands and audited override kinds', async () => {
    api.mockImplementation(async (path: string) => {
      if (path === '/admin/incidents/incident-1') return { incident, events: [], evidence: [], rescueRunId: 'run-1' }
      if (path === '/admin/incidents/incident-1/rescue-source-point') return { lat: -23.5, lng: -46.6 }
      return { ok: true }
    })
    const wrapper = mount(AdminIncidentDetailView, { global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } } })
    await flushPromises()

    await wrapper.get('textarea').setValue('Decisão operacional auditada.')
    await wrapper.findAll('button').find((button) => button.text() === 'Sem reembolso')!.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/admin/incidents/incident-1/commands', expect.objectContaining({
      method: 'POST', body: expect.stringContaining('"command":"NO_REFUND"'),
    }))

    await wrapper.findAll('button').find((button) => button.text() === 'Registrar override')!.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/admin/incidents/incident-1/override', expect.objectContaining({
      method: 'POST', body: expect.stringContaining('"kind":"GEOFENCE"'),
    }))

    await wrapper.findAll('button').find((button) => button.text() === 'Ver ponto privado')!.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/admin/incidents/incident-1/rescue-source-point', expect.objectContaining({ method: 'POST' }))
    expect(wrapper.get('a[href*="google.com/maps"]').attributes('href')).toContain('-23.5,-46.6')
  })
})
