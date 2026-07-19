import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import AdminReturnsView from './AdminReturnsView.vue'

const api = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>(async () => []))
const apiBlob = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<Blob>>(async () => new Blob(['evidence'], { type: 'image/jpeg' })))
vi.mock('../../lib/api', () => ({ api, apiBlob }))

beforeEach(() => {
  vi.restoreAllMocks()
  api.mockReset()
  apiBlob.mockReset()
  apiBlob.mockResolvedValue(new Blob(['evidence'], { type: 'image/jpeg' }))
})

it('loads return evidence through authenticated blob API and revokes it on unmount', async () => {
  const descriptor = { id: 'evidence-1', contentType: 'image/jpeg', createdAt: '2026-07-19T12:00:00Z' }
  api.mockResolvedValue([{
    id: 'order-1', storeName: 'Loja', driverName: 'Driver', driverPhone: null,
    returnPendingAgeMinutes: 2, returnBasePayCents: 500, returnBonusCents: 250,
    returnTotalPayCents: 750, failReason: 'NO_ANSWER', driverReturnedAt: null,
    returnEvidence: [descriptor],
  }])
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:admin-evidence')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

  const wrapper = mount(AdminReturnsView)
  await flushPromises()

  expect(apiBlob).toHaveBeenCalledWith('/return-evidence/evidence-1')
  expect(createUrl).toHaveBeenCalled()
  wrapper.unmount()
  expect(revokeUrl).toHaveBeenCalledWith('blob:admin-evidence')
})

it('renders a neutral placeholder when private evidence is inaccessible', async () => {
  const descriptor = { id: 'evidence-1', contentType: 'image/jpeg', createdAt: '2026-07-19T12:00:00Z' }
  api.mockResolvedValue([{
    id: 'order-1', storeName: 'Loja', driverName: 'Driver', driverPhone: null,
    returnPendingAgeMinutes: 2, returnBasePayCents: 500, returnBonusCents: 250,
    returnTotalPayCents: 750, failReason: 'NO_ANSWER', driverReturnedAt: null,
    returnEvidence: [descriptor],
  }])
  apiBlob.mockRejectedValueOnce(new Error('Not Found'))
  const createUrl = vi.spyOn(URL, 'createObjectURL')

  const wrapper = mount(AdminReturnsView)
  await flushPromises()

  expect(wrapper.text()).toContain('Comprovante indisponível')
  expect(createUrl).not.toHaveBeenCalled()
  wrapper.unmount()
})
