import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AdminIncidentDetailView from './AdminIncidentDetailView.vue'
import AdminIncidentsView from './AdminIncidentsView.vue'

const api = vi.hoisted(() => vi.fn())
vi.mock('../../lib/api', () => ({ api, apiBlob: vi.fn() }))
vi.mock('vue-router', () => ({ useRoute: () => ({ params: { incidentId: 'incident-1' } }) }))

const stubs = { RouterLink: { template: '<a><slot /></a>' } }

const incident = {
  id: 'incident-1', family: 'CARGO_DAMAGE', type: 'GOODS_DAMAGED_IN_TRANSIT', visibility: 'INTERNAL',
  orderId: 'order-1', storeName: 'Loja', affectedTaskId: 'task-1', originRole: 'DRIVER',
  currentDeadlineAt: null, holdsStoreProceeds: true, outcome: null,
  createdAt: '2026-07-22T12:00:00.000Z', closedAt: null, privateNote: null, publicReasonCode: null,
}

beforeEach(() => {
  api.mockReset()
  vi.stubGlobal('confirm', vi.fn(() => true))
})

describe('ADMIN unified incident UI', () => {
  it('renders the family-filtered queue with open counters', async () => {
    api.mockResolvedValue({ incidents: [incident], openByFamily: { CARGO_DAMAGE: 1 } })
    const wrapper = mount(AdminIncidentsView, { global: { stubs } })
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/admin/fulfillment-incidents?limit=100&open=true')
    expect(wrapper.text()).toContain('GOODS_DAMAGED_IN_TRANSIT')
    expect(wrapper.text()).toContain('CARGO_DAMAGE')
    expect(wrapper.text()).toContain('1 abertos')
    expect(wrapper.text()).toContain('retém repasse')
  })

  it('reloads with the selected family filter', async () => {
    api.mockResolvedValue({ incidents: [], openByFamily: {} })
    const wrapper = mount(AdminIncidentsView, { global: { stubs } })
    await flushPromises()
    await wrapper.get('select[aria-label="Família"]').setValue('SAFETY')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/admin/fulfillment-incidents?limit=100&family=SAFETY&open=true')
    wrapper.unmount()
  })

  it('shows the custody holder and closes the incident with an explicit outcome', async () => {
    api.mockImplementation(async (path: string) => {
      if (path === '/admin/fulfillment-incidents/incident-1') {
        return {
          incident,
          events: [{ code: 'CARGO_DAMAGE_REPORTED', actorRole: 'DRIVER', createdAt: '2026-07-22T12:00:00.000Z' }],
          holder: { assignmentId: 'asg-1', driverUserId: 'driver-1', driverName: 'Duda', jobId: 'job-1' },
        }
      }
      return { ok: true }
    })
    const wrapper = mount(AdminIncidentDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('Duda')
    expect(wrapper.text()).toContain('CARGO_DAMAGE_REPORTED')

    await wrapper.get('select[aria-label="Desfecho"]').setValue('RESPONSIBILITY_RECORDED')
    await wrapper.get('textarea[aria-label="Nota privada"]').setValue('Responsabilidade registrada.')
    await wrapper.findAll('button').find((b) => b.text() === 'Encerrar')!.trigger('click')
    await flushPromises()

    const call = api.mock.calls.find(([p]) => p === '/admin/fulfillment-incidents/incident-1/resolve')
    expect(call).toBeTruthy()
    const body = JSON.parse(String(call![1].body)) as { outcome: string; note: string }
    expect(body.outcome).toBe('RESPONSIBILITY_RECORDED')
    expect(body.note).toBe('Responsabilidade registrada.')
  })

  it('hides the resolve form for an already closed incident', async () => {
    api.mockResolvedValue({
      incident: { ...incident, closedAt: '2026-07-23T10:00:00.000Z', outcome: 'ADMIN_RESOLVED', holdsStoreProceeds: false },
      events: [], holder: null,
    })
    const wrapper = mount(AdminIncidentDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('Encerrado')
    expect(wrapper.findAll('button').find((b) => b.text() === 'Encerrar')).toBeUndefined()
  })
})
