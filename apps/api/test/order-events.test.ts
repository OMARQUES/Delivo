import { describe, expect, it, vi } from 'vitest'
import { addEvent } from '../src/services/order-events'

describe('addEvent', () => {
  it('returns the committed domain occurrence id', async () => {
    const occurrenceId = crypto.randomUUID()
    const returning = vi.fn(async () => [{ id: occurrenceId }])
    const values = vi.fn(() => ({ returning }))
    const insert = vi.fn(() => ({ values }))
    await expect(addEvent({ insert } as never, crypto.randomUUID(), 'PENDING', 'SYSTEM', null))
      .resolves.toBe(occurrenceId)
  })

  it('fails closed when the insert returns no occurrence', async () => {
    const returning = vi.fn(async () => [])
    const values = vi.fn(() => ({ returning }))
    const insert = vi.fn(() => ({ values }))
    await expect(addEvent({ insert } as never, crypto.randomUUID(), 'PENDING', 'SYSTEM', null))
      .rejects.toThrow('order event unavailable')
  })
})
