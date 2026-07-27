import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { reconcileUploadOrphans } from '../src/uploads/orphan-reconciliation.service'
import { attachStoreLogoUpload } from '../src/uploads/upload-storage.service'
import { uploadOrphanScanState } from '../src/db/schema'
import {
  closeTestDb, createActiveStoreTestFixture, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

const NOW = new Date('2026-07-20T12:00:00.000Z')
const OLD = new Date(NOW.getTime() - 25 * 60 * 60 * 1000) // 25h — passou a carência
const YOUNG = new Date(NOW.getTime() - 1 * 60 * 60 * 1000) // 1h — dentro da carência
const EXACT_24H = new Date(NOW.getTime() - 24 * 60 * 60 * 1000)

function r2Object(key: string, uploaded: Date) {
  return { key, uploaded, size: 10 }
}

/** Fake de bucket R2 com uma única página fixa por prefixo. */
function fakeBucket(pages: Record<string, { objects: ReturnType<typeof r2Object>[]; truncated?: boolean; cursor?: string }>) {
  const list = vi.fn(async (opts: { prefix: string; cursor?: string; limit: number }) => {
    const page = pages[opts.prefix] ?? { objects: [] }
    return { objects: page.objects, truncated: page.truncated ?? false, cursor: page.cursor, delimitedPrefixes: [] }
  })
  const del = vi.fn(async () => undefined)
  return { bucket: { list, delete: del } as unknown as R2Bucket, list, del }
}

const emptyBucket = () => fakeBucket({}).bucket

async function seedStore() {
  return createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID()}`, category: 'RESTAURANTE', phone: '11999990000',
    city: 'SP', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `dono-${crypto.randomUUID()}@test.local` },
  })
}

async function scopeRow(scope: string) {
  const [row] = await testDb.select().from(uploadOrphanScanState).where(sql`${uploadOrphanScanState.scope} = ${scope}`)
  return row
}

describe('reconcileUploadOrphans — scope & listing', () => {
  it('lists each of the four scopes once with its exact prefix and clamped limit', async () => {
    const pub = fakeBucket({})
    const ev = fakeBucket({})
    await reconcileUploadOrphans({ db: testDb, publicBucket: pub.bucket, evidenceBucket: ev.bucket, now: NOW, pageSize: 500 })
    const prefixes = [...pub.list.mock.calls, ...ev.list.mock.calls].map((c) => (c[0] as { prefix: string }).prefix).sort()
    expect(prefixes).toEqual([
      'incident-evidence/v1/',
      'logos/v1/',
      'products/v1/',
      'return-evidence/v1/',
    ])
    for (const call of [...pub.list.mock.calls, ...ev.list.mock.calls]) {
      expect((call[0] as { limit: number }).limit).toBe(100) // 500 → clamp 100
    }
  })

  it('self-heals the four scope rows even after a truncate', async () => {
    await reconcileUploadOrphans({ db: testDb, publicBucket: emptyBucket(), evidenceBucket: emptyBucket(), now: NOW })
    const rows = await testDb.select().from(uploadOrphanScanState)
    expect(rows.map((r) => r.scope).sort()).toEqual([
      'PRIVATE_INCIDENT_EVIDENCE_V1',
      'PRIVATE_RETURN_EVIDENCE_V1',
      'PUBLIC_LOGOS_V1',
      'PUBLIC_PRODUCTS_V1',
    ])
  })
})

describe('reconcileUploadOrphans — age & reference', () => {
  it('deletes only unreferenced objects older than 24h; keeps young, exact-24h, and referenced', async () => {
    const store = await seedStore()
    const liveKey = `logos/v1/${crypto.randomUUID()}.webp`
    await attachStoreLogoUpload(testDb, { storeId: store.id, key: liveKey, sizeBytes: 100, quotaBytes: 1_000_000 })
    const orphanKey = `logos/v1/${crypto.randomUUID()}.webp`
    const exactKey = `logos/v1/${crypto.randomUUID()}.webp`
    const pub = fakeBucket({
      'logos/v1/': {
        objects: [
          r2Object(orphanKey, OLD), // órfão antigo → apagar
          r2Object(liveKey, OLD), // referenciado → manter
          r2Object(`logos/v1/${crypto.randomUUID()}.webp`, YOUNG), // jovem → manter
          r2Object(exactKey, EXACT_24H), // exatamente 24h (uploaded <= now-24h) → candidato → apagar
        ],
      },
    })
    const summary = await reconcileUploadOrphans({ db: testDb, publicBucket: pub.bucket, evidenceBucket: emptyBucket(), now: NOW })
    expect(pub.del).toHaveBeenCalledTimes(2)
    expect(pub.del).toHaveBeenCalledWith(orphanKey)
    expect(pub.del).toHaveBeenCalledWith(exactKey)
    expect(summary).toMatchObject({ deleted: 2, referencedSkipped: 1, youngSkipped: 1, objectsListed: 4 })
  })

  it('does not delete a reference that appears between listing and the pre-delete recheck', async () => {
    const store = await seedStore()
    const key = `logos/v1/${crypto.randomUUID()}.webp`
    // No momento da listagem NÃO existe referência; ela é criada como efeito colateral da
    // própria listagem (simula um upload concorrente), ANTES da recheca autoritativa feita
    // imediatamente antes do delete. Prova que a recheca — não o estado da listagem — decide.
    const list = vi.fn(async (o: { prefix: string }) => {
      if (o.prefix === 'logos/v1/') {
        await attachStoreLogoUpload(testDb, { storeId: store.id, key, sizeBytes: 100, quotaBytes: 1_000_000 })
        return { objects: [r2Object(key, OLD)], truncated: false, cursor: undefined, delimitedPrefixes: [] }
      }
      return { objects: [], truncated: false, cursor: undefined, delimitedPrefixes: [] }
    })
    const del = vi.fn(async () => undefined)
    const pub = { list, delete: del } as unknown as R2Bucket
    const summary = await reconcileUploadOrphans({ db: testDb, publicBucket: pub, evidenceBucket: emptyBucket(), now: NOW })
    expect(del).not.toHaveBeenCalled()
    expect(summary.referencedSkipped).toBe(1)
  })

  it('retains the cursor and records R2_DELETE_FAILED on a delete failure, isolating other scopes', async () => {
    await reconcileUploadOrphans({ db: testDb, publicBucket: emptyBucket(), evidenceBucket: emptyBucket(), now: NOW })
    await testDb.update(uploadOrphanScanState).set({ cursor: 'KEEP-ME' })
      .where(eq(uploadOrphanScanState.scope, 'PUBLIC_LOGOS_V1'))
    const oldKey = `logos/v1/${crypto.randomUUID()}.webp` // antigo, sem referência
    const list = vi.fn(async (o: { prefix: string }) => (o.prefix === 'logos/v1/'
      ? { objects: [r2Object(oldKey, OLD)], truncated: false, cursor: undefined, delimitedPrefixes: [] }
      : { objects: [], truncated: false, cursor: undefined, delimitedPrefixes: [] }))
    const del = vi.fn(async () => { throw new Error('r2 delete boom') })
    const pub = { list, delete: del } as unknown as R2Bucket
    const summary = await reconcileUploadOrphans({ db: testDb, publicBucket: pub, evidenceBucket: emptyBucket(), now: NOW })
    expect(summary).toMatchObject({ failed: 1, deleted: 0, scopesClaimed: 4 })
    const row = await scopeRow('PUBLIC_LOGOS_V1')
    expect(row!.cursor).toBe('KEEP-ME') // cursor retido para retentar
    expect(row!.lastFailure).toBe('R2_DELETE_FAILED')
    expect(row!.leaseOwner).toBeNull()
  })

  it('isolates a scope whose claim transaction fails and still processes the rest', async () => {
    await reconcileUploadOrphans({ db: testDb, publicBucket: emptyBucket(), evidenceBucket: emptyBucket(), now: NOW })
    const orig = testDb.transaction.bind(testDb)
    let calls = 0
    const spy = vi.spyOn(testDb, 'transaction').mockImplementation(((fn: Parameters<typeof testDb.transaction>[0]) => {
      calls += 1
      if (calls === 1) return Promise.reject(new Error('claim boom')) // 1ª transação = claim do 1º escopo
      return orig(fn)
    }) as typeof testDb.transaction)
    const summary = await reconcileUploadOrphans({ db: testDb, publicBucket: emptyBucket(), evidenceBucket: emptyBucket(), now: NOW })
    spy.mockRestore()
    expect(summary.failed).toBeGreaterThanOrEqual(1)
    expect(summary.scopesClaimed).toBe(3) // os outros três escopos seguiram
  })

  it('recovers a lease that is missing its deadline component', async () => {
    await reconcileUploadOrphans({ db: testDb, publicBucket: emptyBucket(), evidenceBucket: emptyBucket(), now: NOW })
    // Owner presente porém deadline nulo ⇒ componente ausente ⇒ recuperável.
    await testDb.update(uploadOrphanScanState).set({ leaseOwner: 'stale', leasedUntil: null })
      .where(eq(uploadOrphanScanState.scope, 'PUBLIC_LOGOS_V1'))
    const pub = fakeBucket({})
    await reconcileUploadOrphans({ db: testDb, publicBucket: pub.bucket, evidenceBucket: emptyBucket(), now: NOW })
    expect(pub.list.mock.calls.some((c) => (c[0] as { prefix: string }).prefix === 'logos/v1/')).toBe(true)
    expect((await scopeRow('PUBLIC_LOGOS_V1'))!.leaseOwner).toBeNull()
  })
})

describe('reconcileUploadOrphans — cursor & lease', () => {
  it('advances a truncated cursor and resets to null on a completed pass', async () => {
    const truncated = fakeBucket({ 'logos/v1/': { objects: [], truncated: true, cursor: 'CURSOR-XYZ' } })
    await reconcileUploadOrphans({ db: testDb, publicBucket: truncated.bucket, evidenceBucket: emptyBucket(), now: NOW })
    expect((await scopeRow('PUBLIC_LOGOS_V1'))!.cursor).toBe('CURSOR-XYZ')

    const complete = fakeBucket({ 'logos/v1/': { objects: [], truncated: false } })
    await reconcileUploadOrphans({ db: testDb, publicBucket: complete.bucket, evidenceBucket: emptyBucket(), now: NOW })
    expect((await scopeRow('PUBLIC_LOGOS_V1'))!.cursor).toBeNull()
    // O cursor persistido é passado na próxima listagem daquele escopo.
    expect((complete.list.mock.calls[0]![0] as { cursor?: string }).cursor).toBe('CURSOR-XYZ')
  })

  it('skips a scope whose lease is still live and recovers an expired one', async () => {
    await reconcileUploadOrphans({ db: testDb, publicBucket: emptyBucket(), evidenceBucket: emptyBucket(), now: NOW })
    // Lease vivo no futuro → escopo é pulado.
    await testDb.update(uploadOrphanScanState)
      .set({ leaseOwner: 'other', leasedUntil: new Date(NOW.getTime() + 60_000) })
      .where(eq(uploadOrphanScanState.scope, 'PUBLIC_LOGOS_V1'))
    const live = fakeBucket({})
    const skipped = await reconcileUploadOrphans({ db: testDb, publicBucket: live.bucket, evidenceBucket: emptyBucket(), now: NOW })
    expect(live.list.mock.calls.some((c) => (c[0] as { prefix: string }).prefix === 'logos/v1/')).toBe(false)
    expect(skipped.scopesClaimed).toBe(3) // só os outros três escopos

    // Lease expirado → recuperado.
    await testDb.update(uploadOrphanScanState)
      .set({ leaseOwner: 'crashed', leasedUntil: new Date(NOW.getTime() - 60_000) })
      .where(eq(uploadOrphanScanState.scope, 'PUBLIC_LOGOS_V1'))
    const recovered = fakeBucket({})
    await reconcileUploadOrphans({ db: testDb, publicBucket: recovered.bucket, evidenceBucket: emptyBucket(), now: NOW })
    expect(recovered.list.mock.calls.some((c) => (c[0] as { prefix: string }).prefix === 'logos/v1/')).toBe(true)
    const row = await scopeRow('PUBLIC_LOGOS_V1')
    expect(row!.leaseOwner).toBeNull() // liberado ao fim
  })
})

describe('reconcileUploadOrphans — failure handling', () => {
  it('retains the cursor and records a bounded failure class on a list failure, isolating other scopes', async () => {
    // Semeia um cursor para PUBLIC_LOGOS_V1 e faz a listagem daquele prefixo falhar.
    await reconcileUploadOrphans({ db: testDb, publicBucket: emptyBucket(), evidenceBucket: emptyBucket(), now: NOW })
    await testDb.update(uploadOrphanScanState).set({ cursor: 'KEEP-ME' })
      .where(eq(uploadOrphanScanState.scope, 'PUBLIC_LOGOS_V1'))

    const list = vi.fn(async (opts: { prefix: string; cursor?: string; limit: number }) => {
      if (opts.prefix === 'logos/v1/') throw new Error('r2 list boom')
      return { objects: [], truncated: false, cursor: undefined, delimitedPrefixes: [] }
    })
    const pub = { list, delete: vi.fn(async () => undefined) } as unknown as R2Bucket
    const summary = await reconcileUploadOrphans({ db: testDb, publicBucket: pub, evidenceBucket: emptyBucket(), now: NOW })

    expect(summary.failed).toBe(1)
    const row = await scopeRow('PUBLIC_LOGOS_V1')
    expect(row!.cursor).toBe('KEEP-ME') // cursor retido para retentar a mesma página
    expect(row!.lastFailure).toBe('R2_LIST_FAILED')
    expect(row!.leaseOwner).toBeNull()
    // Produtos (outro escopo) seguiu normalmente.
    expect(summary.scopesClaimed).toBe(4)
  })

  it('clamps a tiny page size to at least 1 and never paginates twice', async () => {
    const pub = fakeBucket({ 'logos/v1/': { objects: [], truncated: true, cursor: 'C1' } })
    await reconcileUploadOrphans({ db: testDb, publicBucket: pub.bucket, evidenceBucket: emptyBucket(), now: NOW, pageSize: 0 })
    const logoCalls = pub.list.mock.calls.filter((c) => (c[0] as { prefix: string }).prefix === 'logos/v1/')
    expect(logoCalls).toHaveLength(1) // uma única página, mesmo com truncated
    expect((logoCalls[0]![0] as { limit: number }).limit).toBe(1) // 0 → clamp 1
  })

  it('treats truncated:true without a cursor as a failure and retains the prior cursor', async () => {
    await reconcileUploadOrphans({ db: testDb, publicBucket: emptyBucket(), evidenceBucket: emptyBucket(), now: NOW })
    await testDb.update(uploadOrphanScanState).set({ cursor: 'PRIOR' })
      .where(eq(uploadOrphanScanState.scope, 'PUBLIC_LOGOS_V1'))
    // Página truncada sem cursor é inutilizável (não há como paginar).
    const pub = fakeBucket({ 'logos/v1/': { objects: [], truncated: true, cursor: undefined } })
    const summary = await reconcileUploadOrphans({ db: testDb, publicBucket: pub.bucket, evidenceBucket: emptyBucket(), now: NOW })
    expect(summary.failed).toBe(1)
    const row = await scopeRow('PUBLIC_LOGOS_V1')
    expect(row!.cursor).toBe('PRIOR') // preserva o cursor anterior, não reinicia em null
    expect(row!.lastFailure).toBe('R2_LIST_TRUNCATED_NO_CURSOR')
  })

  it('records DB_REFERENCE_FAILED and retains the cursor when the reference check throws', async () => {
    await reconcileUploadOrphans({ db: testDb, publicBucket: emptyBucket(), evidenceBucket: emptyBucket(), now: NOW })
    await testDb.update(uploadOrphanScanState).set({ cursor: 'PRIOR' })
      .where(eq(uploadOrphanScanState.scope, 'PUBLIC_LOGOS_V1'))
    const oldKey = `logos/v1/${crypto.randomUUID()}.webp`
    const del = vi.fn(async () => undefined)
    const list = vi.fn(async (o: { prefix: string }) => (o.prefix === 'logos/v1/'
      ? { objects: [r2Object(oldKey, OLD)], truncated: false, cursor: undefined, delimitedPrefixes: [] }
      : { objects: [], truncated: false, cursor: undefined, delimitedPrefixes: [] }))
    const pub = { list, delete: del } as unknown as R2Bucket
    // db cujo `.select` lança (afeta só a checagem de referência); `transaction`/`insert` reais.
    const refFailDb = {
      select: () => { throw new Error('reference query boom') },
      transaction: testDb.transaction.bind(testDb),
      insert: testDb.insert.bind(testDb),
    } as unknown as typeof testDb
    const summary = await reconcileUploadOrphans({ db: refFailDb, publicBucket: pub, evidenceBucket: emptyBucket(), now: NOW })
    expect(summary.failed).toBe(1)
    expect(del).not.toHaveBeenCalled() // nunca apaga sem confirmar não-referência
    const row = await scopeRow('PUBLIC_LOGOS_V1')
    expect(row!.cursor).toBe('PRIOR')
    expect(row!.lastFailure).toBe('DB_REFERENCE_FAILED')
  })

  it('counts a failure and does not crash when the final lease release fails', async () => {
    await reconcileUploadOrphans({ db: testDb, publicBucket: emptyBucket(), evidenceBucket: emptyBucket(), now: NOW })
    const orig = testDb.transaction.bind(testDb)
    let calls = 0
    const spy = vi.spyOn(testDb, 'transaction').mockImplementation(((fn: Parameters<typeof testDb.transaction>[0]) => {
      calls += 1
      if (calls === 2) return Promise.reject(new Error('release boom')) // 2ª transação = release do 1º escopo
      return orig(fn)
    }) as typeof testDb.transaction)
    const summary = await reconcileUploadOrphans({ db: testDb, publicBucket: emptyBucket(), evidenceBucket: emptyBucket(), now: NOW })
    spy.mockRestore()
    expect(summary.failed).toBeGreaterThanOrEqual(1) // release falhou, contado
    expect(summary.scopesClaimed).toBe(4) // todos foram claimed; os demais seguiram
  })

  it('does not clobber a lease whose owner changed before release (owner-guarded)', async () => {
    await reconcileUploadOrphans({ db: testDb, publicBucket: emptyBucket(), evidenceBucket: emptyBucket(), now: NOW })
    // Após o nosso claim, a listagem "rouba" o lease (outro dono, futuro) antes do release.
    const list = vi.fn(async (o: { prefix: string }) => {
      if (o.prefix === 'logos/v1/') {
        await testDb.update(uploadOrphanScanState)
          .set({ leaseOwner: 'thief', leasedUntil: new Date(NOW.getTime() + 60_000) })
          .where(eq(uploadOrphanScanState.scope, 'PUBLIC_LOGOS_V1'))
      }
      return { objects: [], truncated: false, cursor: undefined, delimitedPrefixes: [] }
    })
    const pub = { list, delete: vi.fn(async () => undefined) } as unknown as R2Bucket
    await reconcileUploadOrphans({ db: testDb, publicBucket: pub, evidenceBucket: emptyBucket(), now: NOW })
    // O release owner-guarded não sobrescreve o lease do novo dono.
    expect((await scopeRow('PUBLIC_LOGOS_V1'))!.leaseOwner).toBe('thief')
  })

  it('recovers and resumes real work after a crashed lease expires', async () => {
    const store = await seedStore()
    const orphan = `logos/v1/${crypto.randomUUID()}.webp` // antigo e sem referência
    await reconcileUploadOrphans({ db: testDb, publicBucket: emptyBucket(), evidenceBucket: emptyBucket(), now: NOW })
    // Crash: execução anterior deixou lease não liberado, cursor parcial, agora expirado.
    await testDb.update(uploadOrphanScanState)
      .set({ leaseOwner: 'crashed-run', leasedUntil: new Date(NOW.getTime() - 60_000), cursor: 'PARTIAL' })
      .where(eq(uploadOrphanScanState.scope, 'PUBLIC_LOGOS_V1'))
    void store
    const pub = fakeBucket({ 'logos/v1/': { objects: [r2Object(orphan, OLD)] } })
    const summary = await reconcileUploadOrphans({ db: testDb, publicBucket: pub.bucket, evidenceBucket: emptyBucket(), now: NOW })
    expect(pub.del).toHaveBeenCalledWith(orphan) // retry retomou e processou a página
    expect(summary.deleted).toBe(1)
    const row = await scopeRow('PUBLIC_LOGOS_V1')
    expect(row!.leaseOwner).toBeNull() // liberado após sucesso
    expect(row!.cursor).toBeNull() // passada completa
  })
})
