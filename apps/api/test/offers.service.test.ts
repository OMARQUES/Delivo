import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createActiveStoreTestFixture, closeTestDb, migrateTestDb, registerTestPushDevice, testDb, truncateAll } from './helpers/test-db'
import { createVerifiedTestAccount } from './helpers/test-db'
import { acceptOffer, closeExpiredOffers, closeOffer, createOffer, dismissOffer, listOpenOffers, listStoreOffers } from '../src/services/offer.service'
import { driverOffers, offerAcceptances, pushOutbox, storeDrivers, users } from '../src/db/schema'
import { listDriverLinks, listStoreDrivers } from '../src/services/store-driver.service'
import { startShift } from '../src/services/shift.service'

let storeA: string
let storeB: string
let drivers: string[]

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const base = { category: 'RESTAURANTE' as const, phone: '4433334444', city: 'Maringá', addressText: 'Rua A', lat: -23.4, lng: -51.9 }
  storeA = (await createActiveStoreTestFixture({ ...base, name: 'A', slug: 'oferta-a', owner: { name: 'A', email: 'a@offers.test', password: 'senha123' } })).id
  storeB = (await createActiveStoreTestFixture({ ...base, phone: '4433335555', name: 'B', slug: 'oferta-b', owner: { name: 'B', email: 'b@offers.test', password: 'senha123' } })).id
  drivers = []
  for (let index = 0; index < 3; index += 1) {
    const user = await createVerifiedTestAccount(testDb, { name: `Driver ${index}`, phone: `4491111111${index}`, password: 'senha123', role: 'DRIVER', acceptedTerms: true }, 'secret')
    await testDb.update(users).set({ status: 'ACTIVE' }).where(eq(users.id, user.user.id))
    drivers.push(user.user.id)
  }
})
afterAll(closeTestDb)

const weekly = (storeId: string, slots = 2, start = '11:00', end = '15:00') => createOffer(testDb, storeId, {
  dailyRateCents: 8_000, perDeliveryCents: 700, slots, start, end,
  recurrence: { kind: 'WEEKLY', days: [1] }, note: 'Levar bag',
})

describe('serviço de ofertas', () => {
  it('publica, lista aceites e cria vínculo confirmado com os termos', async () => {
    const offer = await weekly(storeA)
    expect(await listOpenOffers(testDb, drivers[0]!)).toMatchObject([{ id: offer.id, storeName: 'A' }])
    const accepted = await acceptOffer(testDb, drivers[0]!, offer.id)
    expect(accepted.link).toMatchObject({ status: 'CONFIRMED', dailyRateCents: 8_000, schedule: [{ dow: 1, start: '11:00', end: '15:00' }] })
    expect(await listOpenOffers(testDb, drivers[0]!)).toHaveLength(0)
    expect(await listStoreOffers(testDb, storeA)).toMatchObject([{ id: offer.id, acceptedCount: 1, acceptances: [{ driverName: 'Driver 0' }] }])
  })

  it('enqueues vacancy Push for active eligible Drivers', async () => {
    for (const [index, userId] of drivers.entries()) {
      await registerTestPushDevice(testDb, userId, 'DRIVER', {
        installationId: `vacancy-install-${index}`, client: 'DRIVER_WEB', fid: `vacancy-fid-${index}`,
      })
    }
    const offer = await weekly(storeA)
    const outbox = await testDb.select().from(pushOutbox)
      .where(eq(pushOutbox.referenceId, offer.id))
    expect(outbox).toHaveLength(3)
    expect(outbox.every((row) => row.kind === 'DRIVER_SLOT_OFFER')).toBe(true)
  })

  it('invalidates vacancy Push when closed or when dated recurrence expires', async () => {
    for (const [index, userId] of drivers.entries()) {
      await registerTestPushDevice(testDb, userId, 'DRIVER', { installationId: `close-install-${index}`, client: 'DRIVER_WEB', fid: `close-fid-${index}` })
    }
    const open = await weekly(storeA)
    await closeOffer(testDb, storeA, open.id)
    expect((await testDb.select().from(pushOutbox).where(eq(pushOutbox.referenceId, open.id))).map((row) => row.kind)).toContain('DRIVER_SLOT_OFFER_INVALIDATED')

    const expired = await createOffer(testDb, storeA, { dailyRateCents: 8_000, perDeliveryCents: 700, slots: 1,
      start: '11:00', end: '15:00', recurrence: { kind: 'DATES', dates: ['2020-01-01'] },
    })
    await closeExpiredOffers(testDb)
    expect((await testDb.select().from(driverOffers).where(eq(driverOffers.id, expired.id)))[0]!.status).toBe('CLOSED')
    expect((await testDb.select().from(pushOutbox).where(eq(pushOutbox.referenceId, expired.id))).map((row) => row.kind)).toContain('DRIVER_SLOT_OFFER_INVALIDATED')
  })

  it('bloqueia conflito antes de gastar vaga', async () => {
    await acceptOffer(testDb, drivers[0]!, (await weekly(storeA)).id)
    const conflict = await weekly(storeB, 1, '13:00', '19:00')
    await expect(acceptOffer(testDb, drivers[0]!, conflict.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Conflito') })
    expect((await testDb.select().from(driverOffers).where(eq(driverOffers.id, conflict.id)))[0]!.acceptedCount).toBe(0)
  })

  it('serializa a última vaga e retorna esgotada ao perdedor', async () => {
    const offer = await weekly(storeA, 1)
    const result = await Promise.allSettled([acceptOffer(testDb, drivers[0]!, offer.id), acceptOffer(testDb, drivers[1]!, offer.id)])
    expect(result.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
    const rejection = result.find((item) => item.status === 'rejected') as PromiseRejectedResult
    expect(rejection.reason).toMatchObject({ status: 409, message: 'Vagas esgotadas' })
    expect((await testDb.select().from(driverOffers).where(eq(driverOffers.id, offer.id)))[0]).toMatchObject({ acceptedCount: 1, status: 'CLOSED' })
    expect(await testDb.select().from(offerAcceptances)).toHaveLength(1)
  })

  it('serializa dois aceites simultâneos do mesmo driver e bloqueia conflito', async () => {
    const first = await weekly(storeA, 1, '11:00', '15:00')
    const second = await weekly(storeB, 1, '13:00', '19:00')
    const result = await Promise.allSettled([acceptOffer(testDb, drivers[2]!, first.id), acceptOffer(testDb, drivers[2]!, second.id)])
    expect(result.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
    const rejection = result.find((item) => item.status === 'rejected') as PromiseRejectedResult
    expect(rejection.reason).toMatchObject({ status: 409, message: expect.stringContaining('Conflito') })
    expect(await testDb.select().from(storeDrivers).where(eq(storeDrivers.driverUserId, drivers[2]!))).toHaveLength(1)
  })

  it('dispensa sem ocupar vaga e cria novo vínculo preservando removido', async () => {
    // Freeze only the civil-date clock so the dated recurrence stays current regardless
    // of the real date. postgres.js timers stay real; restore in finally.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-07-18T12:00:00.000Z'))
    try {
      const dismissed = await weekly(storeA)
      await dismissOffer(testDb, drivers[0]!, dismissed.id)
      expect((await testDb.select().from(driverOffers).where(eq(driverOffers.id, dismissed.id)))[0]!.acceptedCount).toBe(0)
      expect(await listOpenOffers(testDb, drivers[0]!)).toHaveLength(0)

      const old = await testDb.insert(storeDrivers).values({ storeId: storeB, driverUserId: drivers[0]!, status: 'REMOVED' }).returning()
      const dated = await createOffer(testDb, storeB, { dailyRateCents: 9_000, perDeliveryCents: 900, slots: 1,
        start: '17:00', end: '03:00', recurrence: { kind: 'DATES', dates: ['2026-07-18'] },
      })
      const accepted = await acceptOffer(testDb, drivers[0]!, dated.id)
      expect(accepted.link.id).not.toBe(old[0]!.id)
      expect(accepted.link).toMatchObject({ status: 'CONFIRMED', schedule: [{ date: '2026-07-18', start: '17:00', end: '03:00' }] })
      expect(accepted.link.expiresAt).toEqual(new Date('2026-07-19T06:00:00.000Z'))
      expect(await testDb.select().from(storeDrivers).where(eq(storeDrivers.driverUserId, drivers[0]!))).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('oculta vínculo expirado e impede novo turno', async () => {
    const [expiredLink] = await testDb.insert(storeDrivers).values({ storeId: storeA, driverUserId: drivers[0]!, status: 'CONFIRMED',
      expiresAt: new Date(Date.now() - 60_000), schedule: [{ date: '2020-01-01', start: '09:00', end: '18:00' }],
    }).returning()
    expect(await listDriverLinks(testDb, drivers[0]!)).toHaveLength(0)
    expect(await listStoreDrivers(testDb, storeA)).toHaveLength(0)
    await expect(startShift(testDb, drivers[0]!, expiredLink!.id, { lat: -23.4, lng: -51.9 })).rejects.toMatchObject({ status: 409, message: 'Vínculo expirado' })
  })
})
