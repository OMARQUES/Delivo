import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('./api', () => ({ api: mocks.api }))

async function load() {
  vi.resetModules()
  return import('./store-availability')
}

beforeEach(() => vi.clearAllMocks())

describe('store availability controller', () => {
  it('loads and exposes the authoritative isPaused value', async () => {
    mocks.api.mockResolvedValue({ isPaused: false })
    const { storeAvailability } = await load()
    await storeAvailability.refresh()
    expect(storeAvailability.isPaused.value).toBe(false)
  })

  it('PATCHes only isPaused and reconciles the server response', async () => {
    mocks.api.mockResolvedValue({ isPaused: false })
    const { storeAvailability } = await load()
    storeAvailability.sync(true)
    await expect(storeAvailability.setPaused(false)).resolves.toBe(true)
    expect(mocks.api).toHaveBeenCalledWith('/store/me', {
      method: 'PATCH',
      body: JSON.stringify({ isPaused: false }),
    })
    expect(storeAvailability.isPaused.value).toBe(false)
  })

  it('restores the previous value after API failure and blocks concurrent clicks', async () => {
    let reject!: (error: Error) => void
    mocks.api.mockReturnValue(new Promise((_resolve, fail) => { reject = fail }))
    const { storeAvailability } = await load()
    storeAvailability.sync(true)
    const first = storeAvailability.setPaused(false)
    await expect(storeAvailability.setPaused(false)).resolves.toBe(false)
    reject(new Error('hidden server detail'))
    await expect(first).resolves.toBe(false)
    expect(storeAvailability.isPaused.value).toBe(true)
    expect(storeAvailability.error.value).toBe('Não foi possível atualizar o recebimento de pedidos.')
  })
})
