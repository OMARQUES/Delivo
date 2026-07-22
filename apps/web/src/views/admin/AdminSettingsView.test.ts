import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AdminSettingsView from './AdminSettingsView.vue'

const settings = { storeAcceptanceTimeoutMinutes: 10, delayedCancellationMinutes: 90, returnRouteBonusPercent: 50, generalPoolPickupProofRequired: true, updatedAt: new Date().toISOString() }
beforeEach(() => vi.restoreAllMocks())

describe('AdminSettingsView handoff setting', () => {
  it('loads and saves the general-pool pickup-proof toggle', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify(settings)))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...settings, generalPoolPickupProofRequired: false })))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(AdminSettingsView); await flushPromises()
    const toggle = wrapper.get('input[type="checkbox"]')
    expect((toggle.element as HTMLInputElement).checked).toBe(true)
    await toggle.setValue(false); await wrapper.get('form').trigger('submit.prevent'); await flushPromises()
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).generalPoolPickupProofRequired).toBe(false)
  })

  it('sends incident timer overrides, defaulting empty inputs to null', async () => {
    const withTimers = {
      ...settings,
      itemClaimWindowMinutes: null, incidentStoreResponseMinutes: null, routeChangeResponseMinutes: null,
      deliveryContactMinutes: null, driverNoShowMinutes: null,
    }
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify(withTimers)))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...withTimers, driverNoShowMinutes: 7 })))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(AdminSettingsView); await flushPromises()
    // Only set one timer; the rest stay empty and must serialize as null.
    const noShow = wrapper.findAll('input[type="number"]').at(-1)!
    await noShow.setValue(7)
    await wrapper.get('form').trigger('submit.prevent'); await flushPromises()
    const body = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))
    expect(body.driverNoShowMinutes).toBe(7)
    expect(body.itemClaimWindowMinutes).toBeNull()
    expect(body.routeChangeResponseMinutes).toBeNull()
  })
})
