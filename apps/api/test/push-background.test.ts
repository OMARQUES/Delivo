import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  end: vi.fn(),
  createDb: vi.fn(),
  db: {},
}))

vi.mock('../src/db/client', () => ({
  createDb: mocks.createDb,
}))
vi.mock('../src/push/outbox.service', () => ({
  dispatchDuePushOutbox: mocks.dispatch,
}))

import { processPushOutboxInBackground } from '../src/push/background.service'
import type { Env } from '../src/env'

const env = {} as Env

describe('push background lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.end.mockResolvedValue(undefined)
    mocks.dispatch.mockResolvedValue({ claimed: 0 })
    mocks.createDb.mockReturnValue({ db: mocks.db, client: { end: mocks.end } })
  })

  it('does nothing without committed IDs', async () => {
    await processPushOutboxInBackground(env, [])
    expect(mocks.createDb).not.toHaveBeenCalled()
  })

  it('scans the next bounded due batch when IDs are omitted', async () => {
    await processPushOutboxInBackground(env)
    expect(mocks.dispatch).toHaveBeenCalledWith(mocks.db, env, expect.objectContaining({
      ids: undefined, limit: 10, externalRequestBudget: 11, concurrency: 3,
    }))
    expect(mocks.end).toHaveBeenCalledTimes(1)
  })

  it('deduplicates/caps immediate work and always closes its independent client', async () => {
    const ids = Array.from({ length: 15 }, (_, index) => `id-${index}`)
    await processPushOutboxInBackground(env, [...ids, ids[0]!])
    expect(mocks.dispatch).toHaveBeenCalledWith(mocks.db, env, expect.objectContaining({
      ids: ids.slice(0, 10), limit: 10, externalRequestBudget: 11, concurrency: 3,
    }))
    expect(mocks.end).toHaveBeenCalledTimes(1)
  })

  it('closes the client when dispatch fails', async () => {
    mocks.dispatch.mockRejectedValueOnce(new Error('provider unavailable'))
    await expect(processPushOutboxInBackground(env, ['id-1'])).rejects.toThrow('provider unavailable')
    expect(mocks.end).toHaveBeenCalledTimes(1)
  })
})
