import { describe, expect, it, vi } from 'vitest'
import type { Db } from '../src/db/client'
import { runFulfillmentTransaction } from '../src/services/fulfillment-transaction.service'

function fakeDb(outcomes: Array<unknown>): Db {
  const transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => {
    const outcome = outcomes.shift()
    if (outcome instanceof Error) throw outcome
    return work({})
  })
  return { transaction } as unknown as Db
}

function pgError(code: string): Error & { code: string } {
  return Object.assign(new Error(`postgres ${code}`), { code })
}

describe('runFulfillmentTransaction', () => {
  it('retries serialization failures and returns the committed result', async () => {
    const db = fakeDb([pgError('40001'), undefined])
    const work = vi.fn(async () => 'committed')

    await expect(runFulfillmentTransaction(db, work)).resolves.toBe('committed')
    expect(db.transaction).toHaveBeenCalledTimes(2)
    expect(work).toHaveBeenCalledTimes(1)
  })

  it('retries deadlocks but stops after the bounded attempt budget', async () => {
    const db = fakeDb([pgError('40P01'), pgError('40P01'), pgError('40P01'), undefined])
    const work = vi.fn(async () => 'unreachable')

    await expect(runFulfillmentTransaction(db, work)).rejects.toMatchObject({ code: '40P01' })
    expect(db.transaction).toHaveBeenCalledTimes(3)
    expect(work).not.toHaveBeenCalled()
  })

  it('never retries business or integrity failures', async () => {
    const db = fakeDb([pgError('23505'), undefined])
    const work = vi.fn(async () => 'unreachable')

    await expect(runFulfillmentTransaction(db, work)).rejects.toMatchObject({ code: '23505' })
    expect(db.transaction).toHaveBeenCalledTimes(1)
    expect(work).not.toHaveBeenCalled()
  })
})
