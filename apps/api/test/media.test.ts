import { describe, expect, it, vi } from 'vitest'
import { app } from '../src/app'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: {} as never, client: { end: async () => {} } }) }
})

function envWith(bucket: Partial<R2Bucket>) {
  return {
    JWT_SECRET: 'test',
    ALLOWED_ORIGINS: 'http://localhost:5173',
    HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
    BUCKET: bucket as R2Bucket,
  }
}

const UUID = '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d'
const CANONICAL = `logos/v1/${UUID}.webp`

describe('GET /media/:key', () => {
  it('streams a canonical v1 WebP object as image/webp with immutable cache and nosniff', async () => {
    const obj = { body: new Blob(['fake-image']).stream(), httpMetadata: { contentType: 'image/png' } }
    const get = vi.fn(async () => obj as unknown as R2ObjectBody)
    const res = await app.request(`/media/${CANONICAL}`, {}, envWith({ get }))
    expect(res.status).toBe(200)
    // Content type is always the canonical WebP, never echoed from stored metadata.
    expect(res.headers.get('content-type')).toBe('image/webp')
    expect(res.headers.get('cache-control')).toContain('immutable')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await res.text()).toBe('fake-image')
    expect(get).toHaveBeenCalledWith(CANONICAL)
  })

  it('404 for a canonical key with no object', async () => {
    const env = envWith({ get: vi.fn(async () => null) })
    const res = await app.request(`/media/${CANONICAL}`, {}, env)
    expect(res.status).toBe(404)
  })

  it('404 without any R2 lookup for private, legacy, or malformed keys', async () => {
    const keys = [
      'returns/secret.jpg', // SEC-MEDIA-01 private evidence
      'incident-evidence/v1/11111111-1111-4111-8111-111111111111.webp', // private, never public
      'logos/11111111-1111-4111-8111-111111111111.png', // legacy non-v1 raw form
      'products/legacy.jpg', // legacy raw form
      `logos/v1/${UUID}.png`, // wrong extension
      `logos/v1/${UUID.toUpperCase()}.webp`, // uppercase UUID
      `logos/v2/${UUID}.webp`, // wrong version
      `logos/v1/${UUID}.webp/extra`, // extra segment
      '../returns/x.jpg', // traversal
      'unknown/a.webp',
    ]
    for (const key of keys) {
      const get = vi.fn()
      const res = await app.request(`/media/${encodeURI(key)}`, {}, envWith({ get }))
      expect(res.status, `key ${key} must 404`).toBe(404)
      expect(get, `key ${key} must not hit R2`).not.toHaveBeenCalled()
    }
  })
})
