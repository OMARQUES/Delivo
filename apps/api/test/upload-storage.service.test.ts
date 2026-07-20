import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import {
  attachProductPhotoUpload,
  attachStoreLogoUpload,
  deleteNewObjectIfDefinitelyUnreferenced,
  isUploadKeyReferenced,
} from '../src/uploads/upload-storage.service'
import { UploadError } from '../src/uploads/image-normalizer'
import { productCategories, products, stores } from '../src/db/schema'
import {
  closeTestDb, createActiveStoreTestFixture, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

const key = (kind: 'logos' | 'products' | 'return-evidence') => `${kind}/v1/${crypto.randomUUID()}.webp`

async function seedStore(slugSuffix: string = crypto.randomUUID()) {
  return createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${slugSuffix}`, category: 'RESTAURANTE', phone: '11999990000',
    city: 'SP', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `dono-${slugSuffix}@test.local` },
  })
}

async function seedProduct(storeId: string) {
  const [category] = await testDb.insert(productCategories).values({ storeId, name: 'Cat' }).returning()
  const [product] = await testDb.insert(products).values({
    storeId, categoryId: category!.id, name: 'P', basePriceCents: 100,
  }).returning()
  return product!
}

async function logoRow(storeId: string) {
  const [row] = await testDb.select().from(stores).where(sql`${stores.id} = ${storeId}`)
  return row!
}

describe('attachStoreLogoUpload', () => {
  it('attaches a first logo with no replaced key', async () => {
    const store = await seedStore()
    const k = key('logos')
    const result = await attachStoreLogoUpload(testDb, { storeId: store.id, key: k, sizeBytes: 1000, quotaBytes: 1_000_000 })
    expect(result).toEqual({ key: k, sizeBytes: 1000, replacedKey: null })
    const row = await logoRow(store.id)
    expect(row.logoKey).toBe(k)
    expect(row.logoSizeBytes).toBe(1000)
  })

  it('returns the previous key on replacement and updates the size', async () => {
    const store = await seedStore()
    const first = key('logos')
    await attachStoreLogoUpload(testDb, { storeId: store.id, key: first, sizeBytes: 1000, quotaBytes: 1_000_000 })
    const second = key('logos')
    const result = await attachStoreLogoUpload(testDb, { storeId: store.id, key: second, sizeBytes: 2000, quotaBytes: 1_000_000 })
    expect(result.replacedKey).toBe(first)
    expect((await logoRow(store.id)).logoSizeBytes).toBe(2000)
  })

  it('counts product photo sizes toward public usage and rejects over quota', async () => {
    const store = await seedStore()
    const product = await seedProduct(store.id)
    await attachProductPhotoUpload(testDb, { storeId: store.id, productId: product.id, key: key('products'), sizeBytes: 900_000, quotaBytes: 1_000_000 })
    // Logo of 200k would push total to 1.1M > 1M quota.
    await expect(
      attachStoreLogoUpload(testDb, { storeId: store.id, key: key('logos'), sizeBytes: 200_000, quotaBytes: 1_000_000 }),
    ).rejects.toMatchObject({ failureClass: 'QUOTA_EXCEEDED', status: 409 })
    expect((await logoRow(store.id)).logoKey).toBeNull()
  })

  it('accepts a replacement exactly at the quota boundary', async () => {
    const store = await seedStore()
    const first = key('logos')
    await attachStoreLogoUpload(testDb, { storeId: store.id, key: first, sizeBytes: 500_000, quotaBytes: 1_000_000 })
    // Replacement of 1,000,000 replaces the 500k → projected exactly 1,000,000.
    await attachStoreLogoUpload(testDb, { storeId: store.id, key: key('logos'), sizeBytes: 1_000_000, quotaBytes: 1_000_000 })
    expect((await logoRow(store.id)).logoSizeBytes).toBe(1_000_000)
  })

  it('isolates quota between stores', async () => {
    const a = await seedStore('a')
    const b = await seedStore('b')
    await attachStoreLogoUpload(testDb, { storeId: a.id, key: key('logos'), sizeBytes: 900_000, quotaBytes: 1_000_000 })
    // Store B is unaffected by A's usage.
    await attachStoreLogoUpload(testDb, { storeId: b.id, key: key('logos'), sizeBytes: 900_000, quotaBytes: 1_000_000 })
    expect((await logoRow(b.id)).logoSizeBytes).toBe(900_000)
  })
})

describe('attachProductPhotoUpload', () => {
  it('rejects a product of another store as not found', async () => {
    const a = await seedStore('a')
    const b = await seedStore('b')
    const productB = await seedProduct(b.id)
    await expect(
      attachProductPhotoUpload(testDb, { storeId: a.id, productId: productB.id, key: key('products'), sizeBytes: 100, quotaBytes: 1_000_000 }),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('frees quota when an old product photo is replaced', async () => {
    const store = await seedStore()
    const product = await seedProduct(store.id)
    await attachProductPhotoUpload(testDb, { storeId: store.id, productId: product.id, key: key('products'), sizeBytes: 900_000, quotaBytes: 1_000_000 })
    // Replacing the 900k photo with a 950k one projects 950k, under quota.
    await attachProductPhotoUpload(testDb, { storeId: store.id, productId: product.id, key: key('products'), sizeBytes: 950_000, quotaBytes: 1_000_000 })
    const [row] = await testDb.select().from(products).where(sql`${products.id} = ${product.id}`)
    expect(row!.photoSizeBytes).toBe(950_000)
  })
})

describe('Store-row lock serializes concurrent uploads', () => {
  it('permits only one of two uploads that jointly exceed quota', async () => {
    const store = await seedStore()
    const p1 = await seedProduct(store.id)
    const p2 = await seedProduct(store.id)
    // Each 600k fits alone; together 1.2M exceeds the 1M quota.
    const results = await Promise.allSettled([
      attachProductPhotoUpload(testDb, { storeId: store.id, productId: p1.id, key: key('products'), sizeBytes: 600_000, quotaBytes: 1_000_000 }),
      attachProductPhotoUpload(testDb, { storeId: store.id, productId: p2.id, key: key('products'), sizeBytes: 600_000, quotaBytes: 1_000_000 }),
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ failureClass: 'QUOTA_EXCEEDED' })
    // Exactly one product ends up with a photo.
    const rows = await testDb.select().from(products).where(sql`${products.storeId} = ${store.id}`)
    expect(rows.filter((r) => r.photoKey !== null)).toHaveLength(1)
  })
})

describe('isUploadKeyReferenced', () => {
  it('reflects live references per kind', async () => {
    const store = await seedStore()
    const product = await seedProduct(store.id)
    const logoKey = key('logos')
    const photoKey = key('products')
    await attachStoreLogoUpload(testDb, { storeId: store.id, key: logoKey, sizeBytes: 100, quotaBytes: 1_000_000 })
    await attachProductPhotoUpload(testDb, { storeId: store.id, productId: product.id, key: photoKey, sizeBytes: 100, quotaBytes: 1_000_000 })
    expect(await isUploadKeyReferenced(testDb, 'STORE_LOGO', logoKey)).toBe(true)
    expect(await isUploadKeyReferenced(testDb, 'PRODUCT_PHOTO', photoKey)).toBe(true)
    expect(await isUploadKeyReferenced(testDb, 'STORE_LOGO', key('logos'))).toBe(false)
    expect(await isUploadKeyReferenced(testDb, 'PRODUCT_PHOTO', key('products'))).toBe(false)
  })
})

describe('deleteNewObjectIfDefinitelyUnreferenced', () => {
  function fakeBucket() {
    return { delete: vi.fn(async () => undefined) } as unknown as R2Bucket & { delete: ReturnType<typeof vi.fn> }
  }

  it('deletes an object that is definitely unreferenced', async () => {
    const bucket = fakeBucket()
    const k = key('logos')
    const outcome = await deleteNewObjectIfDefinitelyUnreferenced({ db: testDb, bucket, kind: 'STORE_LOGO', key: k })
    expect(outcome).toBe('DELETED')
    expect(bucket.delete).toHaveBeenCalledWith(k)
  })

  it('never deletes a referenced (committed live) object', async () => {
    const store = await seedStore()
    const k = key('logos')
    await attachStoreLogoUpload(testDb, { storeId: store.id, key: k, sizeBytes: 100, quotaBytes: 1_000_000 })
    const bucket = fakeBucket()
    const outcome = await deleteNewObjectIfDefinitelyUnreferenced({ db: testDb, bucket, kind: 'STORE_LOGO', key: k })
    expect(outcome).toBe('REFERENCED_OR_UNCERTAIN')
    expect(bucket.delete).not.toHaveBeenCalled()
  })

  it('treats a reference-check failure as uncertain and never deletes', async () => {
    const bucket = fakeBucket()
    const brokenDb = { select: () => { throw new Error('db down') } } as never
    const outcome = await deleteNewObjectIfDefinitelyUnreferenced({ db: brokenDb, bucket, kind: 'STORE_LOGO', key: key('logos') })
    expect(outcome).toBe('REFERENCED_OR_UNCERTAIN')
    expect(bucket.delete).not.toHaveBeenCalled()
  })

  it('reports a delete failure without throwing', async () => {
    const bucket = { delete: vi.fn(async () => { throw new Error('r2 down') }) } as unknown as R2Bucket
    const outcome = await deleteNewObjectIfDefinitelyUnreferenced({ db: testDb, bucket, kind: 'STORE_LOGO', key: key('logos') })
    expect(outcome).toBe('DELETE_FAILED')
  })
})

// Ensure UploadError import is used even if a future refactor drops direct references.
void UploadError
