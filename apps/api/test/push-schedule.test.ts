import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ process: vi.fn(async () => undefined) }))
vi.mock('../src/push/background.service', () => ({ processPushOutboxInBackground: mocks.process }))

import { scheduleDuePush } from '../src/push/schedule'

describe('scheduleDuePush', () => {
  it('hands a bounded due scan to waitUntil without awaiting the provider', async () => {
    const pending: Promise<unknown>[] = []
    const now = new Date('2026-07-18T12:00:00Z')
    const context = {
      env: { APP_ENV: 'local' },
      executionCtx: { waitUntil: (promise: Promise<unknown>) => pending.push(promise) },
    }
    scheduleDuePush(context as never, now)
    expect(pending).toHaveLength(1)
    await Promise.all(pending)
    expect(mocks.process).toHaveBeenCalledWith(context.env, undefined, now)
  })

  it('leaves cron as fallback when no ExecutionContext is available', () => {
    expect(() => scheduleDuePush({ env: {}, get executionCtx() { throw new Error('no context') } } as never)).not.toThrow()
  })
})
