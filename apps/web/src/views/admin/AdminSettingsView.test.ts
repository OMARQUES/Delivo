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
})
