import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  closeTestDb,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'
import {
  claimFulfillmentCommand,
  completeFulfillmentCommand,
  hashFulfillmentCommandInput,
} from '../src/services/fulfillment-command.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

describe('hashFulfillmentCommandInput', () => {
  it('produces the same hash for the same JSON intent regardless of object key order', async () => {
    const a = await hashFulfillmentCommandInput({
      taskId: 'task-1',
      location: { lat: -23.5, lng: -46.6 },
      components: [{ id: 'line-1', quantity: 2 }],
    })
    const b = await hashFulfillmentCommandInput({
      components: [{ quantity: 2, id: 'line-1' }],
      location: { lng: -46.6, lat: -23.5 },
      taskId: 'task-1',
    })
    expect(a).toBe(b)
    expect(a).toMatch(/^[a-f0-9]{64}$/)
  })
})

describe('fulfillment command receipts', () => {
  it('replays the completed result for the same actor, key, resource, command and intent', async () => {
    const actor = await createVerifiedTestUser({
      name: 'Driver',
      email: `driver-${crypto.randomUUID()}@test.local`,
      role: 'DRIVER',
    })
    const key = crypto.randomUUID()
    const resourceId = crypto.randomUUID()
    const inputHash = await hashFulfillmentCommandInput({ recoveryMode: 'RETURN_TO_STORE' })

    await testDb.transaction(async (tx) => {
      const claim = await claimFulfillmentCommand(tx, {
        actor: { kind: 'USER', role: 'DRIVER', userId: actor.id },
        commandType: 'DRIVER_CANNOT_CONTINUE',
        resourceId,
        idempotencyKey: key,
        inputHash,
      })
      expect(claim.kind).toBe('CLAIMED')
      if (claim.kind !== 'CLAIMED') throw new Error('expected command claim')
      return completeFulfillmentCommand(tx, claim.receiptId, {
        resultCode: 'RETURN_OPENED',
        resultResourceId: 'return-1',
        httpStatus: 200,
        resultBody: '{"result":"RETURN_OPENED"}',
        resultContentType: 'application/json',
      })
    })

    const replay = await testDb.transaction((tx) => claimFulfillmentCommand(tx, {
      actor: { kind: 'USER', role: 'DRIVER', userId: actor.id },
      commandType: 'DRIVER_CANNOT_CONTINUE',
      resourceId,
      idempotencyKey: key,
      inputHash,
    }))

    expect(replay).toEqual({
      kind: 'REPLAY',
      resultCode: 'RETURN_OPENED',
      resultResourceId: 'return-1',
      httpStatus: 200,
      resultBody: '{"result":"RETURN_OPENED"}',
      resultContentType: 'application/json',
    })
  })

  it('rejects the same scoped key when the normalized intent changes', async () => {
    const actor = await createVerifiedTestUser({
      name: 'Driver',
      email: `driver-${crypto.randomUUID()}@test.local`,
      role: 'DRIVER',
    })
    const resourceId = crypto.randomUUID()
    const key = crypto.randomUUID()
    await testDb.transaction(async (tx) => {
      const claim = await claimFulfillmentCommand(tx, {
        actor: { kind: 'USER', role: 'DRIVER', userId: actor.id },
        commandType: 'DRIVER_CANNOT_CONTINUE',
        resourceId,
        idempotencyKey: key,
        inputHash: await hashFulfillmentCommandInput({ recoveryMode: 'RETURN_TO_STORE' }),
      })
      if (claim.kind !== 'CLAIMED') throw new Error('expected command claim')
      await completeFulfillmentCommand(tx, claim.receiptId, {
        resultCode: 'RETURN_OPENED',
        resultResourceId: null,
        httpStatus: 204,
        resultBody: '',
        resultContentType: null,
      })
    })

    await expect(testDb.transaction((tx) => claimFulfillmentCommand(tx, {
      actor: { kind: 'USER', role: 'DRIVER', userId: actor.id },
      commandType: 'DRIVER_CANNOT_CONTINUE',
      resourceId,
      idempotencyKey: key,
      inputHash: 'f'.repeat(64),
    }))).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' })
  })

  it('scopes an identical key independently to different authenticated actors', async () => {
    const firstActor = await createVerifiedTestUser({
      name: 'Driver A',
      email: `driver-a-${crypto.randomUUID()}@test.local`,
      role: 'DRIVER',
    })
    const secondActor = await createVerifiedTestUser({
      name: 'Driver B',
      email: `driver-b-${crypto.randomUUID()}@test.local`,
      role: 'DRIVER',
    })
    const key = crypto.randomUUID()
    const resourceId = crypto.randomUUID()
    const inputHash = await hashFulfillmentCommandInput({})

    const first = await testDb.transaction((tx) => claimFulfillmentCommand(tx, {
      actor: { kind: 'USER', role: 'DRIVER', userId: firstActor.id },
      commandType: 'ARRIVE_STORE',
      resourceId,
      idempotencyKey: key,
      inputHash,
    }))
    const second = await testDb.transaction((tx) => claimFulfillmentCommand(tx, {
      actor: { kind: 'USER', role: 'DRIVER', userId: secondActor.id },
      commandType: 'ARRIVE_STORE',
      resourceId,
      idempotencyKey: key,
      inputHash,
    }))

    expect(first.kind).toBe('CLAIMED')
    expect(second.kind).toBe('CLAIMED')
  })
})
