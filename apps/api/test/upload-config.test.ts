import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import {
  PRIVATE_EVIDENCE_QUOTA_DEFAULT_BYTES,
  PRIVATE_EVIDENCE_QUOTA_MAX_BYTES,
  PRIVATE_EVIDENCE_QUOTA_MIN_BYTES,
  PUBLIC_MEDIA_QUOTA_DEFAULT_BYTES,
  PUBLIC_MEDIA_QUOTA_MAX_BYTES,
  PUBLIC_MEDIA_QUOTA_MIN_BYTES,
  UPLOAD_POLICIES,
  UploadConfigError,
  createUploadObjectKey,
  resolveUploadQuotaConfig,
} from '../src/uploads/config'
import { productCategories, products, stores, uploadOrphanScanState } from '../src/db/schema'
import {
  closeTestDb, createActiveStoreTestFixture, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'

const UUID = '11111111-2222-4333-8444-555555555555'

/** Drizzle envelopa erros do driver; o nome da constraint fica na cadeia de `cause`. */
async function expectDbRejection(promise: Promise<unknown>, pattern: RegExp) {
  const caught = await promise.then(() => undefined, (error: unknown) => error)
  expect(caught, `expected rejection matching ${pattern}`).toBeInstanceOf(Error)
  const messages: string[] = []
  let current: unknown = caught
  while (current instanceof Error) {
    messages.push(current.message)
    current = current.cause
  }
  expect(messages.join('\n')).toMatch(pattern)
}

describe('upload quota config (fail closed)', () => {
  it('uses defaults when both variables are absent', () => {
    expect(resolveUploadQuotaConfig({})).toEqual({
      publicMediaBytes: PUBLIC_MEDIA_QUOTA_DEFAULT_BYTES,
      privateEvidenceBytes: PRIVATE_EVIDENCE_QUOTA_DEFAULT_BYTES,
    })
  })

  it('has the documented defaults and bounds', () => {
    expect(PUBLIC_MEDIA_QUOTA_DEFAULT_BYTES).toBe(536_870_912)
    expect(PUBLIC_MEDIA_QUOTA_MIN_BYTES).toBe(2_097_152)
    expect(PUBLIC_MEDIA_QUOTA_MAX_BYTES).toBe(10_737_418_240)
    expect(PRIVATE_EVIDENCE_QUOTA_DEFAULT_BYTES).toBe(5_368_709_120)
    expect(PRIVATE_EVIDENCE_QUOTA_MIN_BYTES).toBe(5_242_880)
    expect(PRIVATE_EVIDENCE_QUOTA_MAX_BYTES).toBe(107_374_182_400)
  })

  it('accepts inclusive min/max bounds', () => {
    expect(resolveUploadQuotaConfig({
      PUBLIC_MEDIA_QUOTA_BYTES: String(PUBLIC_MEDIA_QUOTA_MIN_BYTES),
      PRIVATE_EVIDENCE_QUOTA_BYTES: String(PRIVATE_EVIDENCE_QUOTA_MIN_BYTES),
    })).toEqual({
      publicMediaBytes: PUBLIC_MEDIA_QUOTA_MIN_BYTES,
      privateEvidenceBytes: PRIVATE_EVIDENCE_QUOTA_MIN_BYTES,
    })
    expect(resolveUploadQuotaConfig({
      PUBLIC_MEDIA_QUOTA_BYTES: String(PUBLIC_MEDIA_QUOTA_MAX_BYTES),
      PRIVATE_EVIDENCE_QUOTA_BYTES: String(PRIVATE_EVIDENCE_QUOTA_MAX_BYTES),
    })).toEqual({
      publicMediaBytes: PUBLIC_MEDIA_QUOTA_MAX_BYTES,
      privateEvidenceBytes: PRIVATE_EVIDENCE_QUOTA_MAX_BYTES,
    })
  })

  it('normalizes surrounding whitespace around valid digits', () => {
    expect(resolveUploadQuotaConfig({ PUBLIC_MEDIA_QUOTA_BYTES: ' 536870912 ' }).publicMediaBytes)
      .toBe(536_870_912)
  })

  it.each([
    ['explicit empty', ''],
    ['whitespace only', '   '],
    ['positive sign', '+536870912'],
    ['negative sign', '-536870912'],
    ['decimal', '536870912.0'],
    ['exponent', '5e8'],
    ['nonnumeric', 'lots'],
    ['unsafe integer', '99999999999999999999'],
    ['below min', String(PUBLIC_MEDIA_QUOTA_MIN_BYTES - 1)],
    ['above max', String(PUBLIC_MEDIA_QUOTA_MAX_BYTES + 1)],
  ])('rejects %s public quota values without echoing the raw value', (_label, raw) => {
    let caught: unknown
    try {
      resolveUploadQuotaConfig({ PUBLIC_MEDIA_QUOTA_BYTES: raw })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(UploadConfigError)
    if (raw.trim().length > 0) {
      expect((caught as Error).message).not.toContain(raw.trim())
    }
  })

  it.each([
    ['below min', String(PRIVATE_EVIDENCE_QUOTA_MIN_BYTES - 1)],
    ['above max', String(PRIVATE_EVIDENCE_QUOTA_MAX_BYTES + 1)],
    ['nonnumeric', 'big'],
  ])('rejects %s private quota values', (_label, raw) => {
    expect(() => resolveUploadQuotaConfig({ PRIVATE_EVIDENCE_QUOTA_BYTES: raw }))
      .toThrow(UploadConfigError)
  })

  it('is pure: reads only the provided input', () => {
    const input = { PUBLIC_MEDIA_QUOTA_BYTES: '2097152' }
    resolveUploadQuotaConfig(input)
    expect(input).toEqual({ PUBLIC_MEDIA_QUOTA_BYTES: '2097152' })
  })
})

describe('upload policies', () => {
  it('defines exact canonical policies per kind', () => {
    expect(UPLOAD_POLICIES.STORE_LOGO).toEqual({
      rawMaxBytes: 2_097_152, outputMaxBytes: 2_097_152, maxWidth: 1024, maxHeight: 1024, quality: 100,
    })
    expect(UPLOAD_POLICIES.PRODUCT_PHOTO).toEqual({
      rawMaxBytes: 2_097_152, outputMaxBytes: 2_097_152, maxWidth: 1600, maxHeight: 1600, quality: 85,
    })
    expect(UPLOAD_POLICIES.INCIDENT_EVIDENCE).toEqual({
      rawMaxBytes: 5_242_880, outputMaxBytes: 5_242_880, maxWidth: 2048, maxHeight: 2048, quality: 100,
    })
  })
})

describe('createUploadObjectKey', () => {
  it('builds exact versioned lowercase-uuid webp keys', () => {
    expect(createUploadObjectKey('STORE_LOGO', UUID)).toBe(`logos/v1/${UUID}.webp`)
    expect(createUploadObjectKey('PRODUCT_PHOTO', UUID)).toBe(`products/v1/${UUID}.webp`)
    expect(createUploadObjectKey('INCIDENT_EVIDENCE', UUID)).toBe(`incident-evidence/v1/${UUID}.webp`)
  })

  it('generates a fresh lowercase uuid key when no id is supplied', () => {
    const key = createUploadObjectKey('STORE_LOGO')
    expect(key).toMatch(/^logos\/v1\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/)
    expect(createUploadObjectKey('STORE_LOGO')).not.toBe(key)
  })
})

describe('upload schema contracts', () => {
  beforeAll(migrateTestDb)
  beforeEach(truncateAll)
  afterAll(closeTestDb)

  async function seedStore() {
    return createActiveStoreTestFixture({
      name: 'Loja', slug: `loja-${crypto.randomUUID()}`, category: 'RESTAURANTE', phone: '11999990000',
      city: 'SP', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
      owner: { name: 'Dono', email: `dono-${crypto.randomUUID()}@test.local` },
    })
  }

  it('rejects a logo key/size pair that is only half populated', async () => {
    const store = await seedStore()
    await expectDbRejection(
      testDb.update(stores).set({ logoKey: `logos/v1/${UUID}.webp` }).where(sql`${stores.id} = ${store.id}`),
      /stores_logo_key_size_coherent/,
    )
  })

  it('rejects a logo size outside 1..2MiB', async () => {
    const store = await seedStore()
    await expectDbRejection(
      testDb.update(stores)
        .set({ logoKey: `logos/v1/${UUID}.webp`, logoSizeBytes: 2_097_153 })
        .where(sql`${stores.id} = ${store.id}`),
      /stores_logo_size_bytes_valid/,
    )
  })

  it('rejects a logo key that is not an exact v1 webp uuid', async () => {
    const store = await seedStore()
    await expectDbRejection(
      testDb.update(stores)
        .set({ logoKey: 'logos/legacy.png', logoSizeBytes: 100 })
        .where(sql`${stores.id} = ${store.id}`),
      /stores_logo_key_canonical/,
    )
  })

  it('accepts a coherent canonical logo key/size pair', async () => {
    const store = await seedStore()
    await testDb.update(stores)
      .set({ logoKey: `logos/v1/${UUID}.webp`, logoSizeBytes: 2_097_152 })
      .where(sql`${stores.id} = ${store.id}`)
    const [row] = await testDb.select().from(stores).where(sql`${stores.id} = ${store.id}`)
    expect(row?.logoSizeBytes).toBe(2_097_152)
  })

  it('rejects a product photo key that is not an exact v1 webp uuid', async () => {
    const store = await seedStore()
    const [category] = await testDb.insert(productCategories)
      .values({ storeId: store.id, name: 'Cat' }).returning()
    const [product] = await testDb.insert(products).values({
      storeId: store.id, categoryId: category!.id, name: 'P', basePriceCents: 100,
    }).returning()
    await expectDbRejection(
      testDb.update(products)
        .set({ photoKey: 'products/legacy.jpg', photoSizeBytes: 100 })
        .where(sql`${products.id} = ${product!.id}`),
      /products_photo_key_canonical/,
    )
  })

  it('accepts a coherent canonical product photo pair', async () => {
    const store = await seedStore()
    const [category] = await testDb.insert(productCategories)
      .values({ storeId: store.id, name: 'Cat' }).returning()
    const [product] = await testDb.insert(products).values({
      storeId: store.id, categoryId: category!.id, name: 'P', basePriceCents: 100,
    }).returning()
    await testDb.update(products)
      .set({ photoKey: `products/v1/${UUID}.webp`, photoSizeBytes: 500 })
      .where(sql`${products.id} = ${product!.id}`)
    const [row] = await testDb.select().from(products).where(sql`${products.id} = ${product!.id}`)
    expect(row?.photoSizeBytes).toBe(500)
  })

  it('constrains orphan scan scopes to the exact three values', async () => {
    // truncateAll wiped the migration seed; the three canonical scopes must be insertable.
    await testDb.insert(uploadOrphanScanState).values([
      { scope: 'PUBLIC_LOGOS_V1' },
      { scope: 'PUBLIC_PRODUCTS_V1' },
      { scope: 'PRIVATE_INCIDENT_EVIDENCE_V1' },
    ])
    const rows = await testDb.select().from(uploadOrphanScanState)
    expect(rows.map((r) => r.scope).sort()).toEqual(
      ['PRIVATE_INCIDENT_EVIDENCE_V1', 'PUBLIC_LOGOS_V1', 'PUBLIC_PRODUCTS_V1'],
    )
    await expectDbRejection(
      testDb.execute(sql`insert into upload_orphan_scan_state (scope) values ('BOGUS_SCOPE')`),
      /upload_orphan_scan_scope_valid/,
    )
  })
})
