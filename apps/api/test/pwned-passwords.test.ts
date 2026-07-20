import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PasswordPolicyError,
  PwnedPasswordsChecker,
  assertPasswordMayBeSet,
  type PasswordRisk,
  type PasswordRiskChecker,
} from '../src/security/pwned-passwords'

async function sha1Upper(password: string): Promise<string> {
  const bytes = new TextEncoder().encode(password.normalize('NFC'))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes as BufferSource))
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, { status })
}

const PW = 'a-plain-password-for-hibp'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('PwnedPasswordsChecker adapter', () => {
  it('keeps the deadline active while a successful response body is still streaming', async () => {
    vi.useFakeTimers()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let markResponseStarted!: () => void
    const responseStarted = new Promise<void>((resolve) => { markResponseStarted = resolve })
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(value) {
          init?.signal?.addEventListener('abort', () => {
            value.error(new DOMException('aborted', 'AbortError'))
          }, { once: true })
        },
      })
      markResponseStarted()
      return new Response(body, { status: 200 })
    })
    const checker = new PwnedPasswordsChecker({ fetch: fetchMock as typeof fetch, timeoutMs: 50 })
    const assessment = checker.assess(PW)
    await responseStarted
    await vi.advanceTimersByTimeAsync(50)
    const outcome = await assessment

    expect(outcome).toBe('UNAVAILABLE')
    expect(warnSpy).toHaveBeenCalledWith('password risk check failed', {
      provider: 'HIBP_PWNED_PASSWORDS',
      failureClass: 'TIMEOUT',
    })
    // A leitura já foi abortada; não fechar novamente o stream em erro.
  })

  it('sends only the 5-char SHA-1 prefix with padding and an honest User-Agent', async () => {
    const hash = await sha1Upper(PW)
    const prefix = hash.slice(0, 5)
    const suffix = hash.slice(5)
    const fetchMock = vi.fn(async () => textResponse(`${suffix}:7\r\n0000000000000000000000000000000000A:2`))
    const checker = new PwnedPasswordsChecker({ fetch: fetchMock as unknown as typeof fetch })
    const risk = await checker.assess(PW)
    expect(risk).toBe('PWNED')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(`https://api.pwnedpasswords.com/range/${prefix}`)
    expect(/[0-9A-F]{5}$/.test(url)).toBe(true)
    const headers = init.headers as Record<string, string>
    expect(headers['Add-Padding']).toBe('true')
    expect(headers['User-Agent']).toMatch(/\S/)
  })

  it('invokes an injected fetch without using the checker as its receiver', async () => {
    const suffix = (await sha1Upper(PW)).slice(5)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const receiverSensitiveFetch = function (this: unknown): Promise<Response> {
      if (this !== undefined) return Promise.reject(new TypeError('Illegal invocation'))
      return Promise.resolve(textResponse(`${suffix}:7`))
    }
    const checker = new PwnedPasswordsChecker({
      fetch: receiverSensitiveFetch as unknown as typeof fetch,
    })

    await expect(checker.assess(PW)).resolves.toBe('PWNED')
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('returns NONE for count 0 and for no suffix match (CRLF supported)', async () => {
    const suffix = (await sha1Upper(PW)).slice(5)
    const zero = new PwnedPasswordsChecker({ fetch: (async () => textResponse(`${suffix}:0\r\nFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF:9`)) as unknown as typeof fetch })
    expect(await zero.assess(PW)).toBe('NONE')
    const absent = new PwnedPasswordsChecker({ fetch: (async () => textResponse('0000000000000000000000000000000000A:3')) as unknown as typeof fetch })
    expect(await absent.assess(PW)).toBe('NONE')
  })

  it('accepts a valid padded range with more than 2,000 suffixes', async () => {
    const suffix = (await sha1Upper(PW)).slice(5)
    const rows = Array.from({ length: 2_001 }, (_value, index) => (
      `${index.toString(16).toUpperCase().padStart(35, '0')}:0`
    )).filter((row) => !row.startsWith(`${suffix}:`))
    rows.push(`${suffix}:7`)
    const checker = new PwnedPasswordsChecker({
      fetch: (async () => textResponse(rows.join('\r\n'))) as unknown as typeof fetch,
    })

    await expect(checker.assess(PW)).resolves.toBe('PWNED')
  })

  it.each([
    ['timeout', () => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), 'TIMEOUT'],
    ['network', () => Promise.reject(new Error('econnreset')), 'NETWORK'],
    ['non-200', () => Promise.resolve(textResponse('whatever', 503)), 'HTTP'],
    ['oversize body', () => Promise.resolve(textResponse('A'.repeat(512 * 1024 + 1))), 'OVERSIZE'],
    ['invalid suffix', () => Promise.resolve(textResponse('not-a-valid-suffix:1')), 'MALFORMED'],
    ['invalid count', () => Promise.resolve(textResponse('0000000000000000000000000000000000A:notnum')), 'MALFORMED'],
    ['malformed line', () => Promise.resolve(textResponse('no-colon-here')), 'MALFORMED'],
    ['conflicting duplicate suffix', () => Promise.resolve(textResponse('0000000000000000000000000000000000A:1\n0000000000000000000000000000000000A:2')), 'MALFORMED'],
  ] as const)('treats %s as UNAVAILABLE with one sanitized warning and no throw', async (_label, fetchImpl, failureClass) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const checker = new PwnedPasswordsChecker({ fetch: fetchImpl as unknown as typeof fetch, timeoutMs: 50 })
    const risk = await checker.assess(PW)
    expect(risk).toBe('UNAVAILABLE')
    expect(warnSpy).toHaveBeenCalledWith('password risk check failed', { provider: 'HIBP_PWNED_PASSWORDS', failureClass })
    // Sanitized: no hash/prefix/body/password in the log.
    const logged = JSON.stringify(warnSpy.mock.calls)
    expect(logged).not.toContain(PW)
  })
})

describe('assertPasswordMayBeSet orchestration', () => {
  const never: PasswordRiskChecker = { assess: vi.fn(async (): Promise<PasswordRisk> => 'NONE') }
  const fixed = (risk: PasswordRisk): PasswordRiskChecker => ({ assess: vi.fn(async () => risk) })

  it('fails mandatory structure before any HIBP call', async () => {
    const checker = fixed('NONE')
    await expect(assertPasswordMayBeSet({ password: 'short', role: 'CUSTOMER', acceptPasswordRisk: false, checker }))
      .rejects.toMatchObject({ code: 'PASSWORD_POLICY_REJECTED' })
    expect(checker.assess).not.toHaveBeenCalled()
  })

  it('throws the warning code for a local match without acknowledgement and never calls HIBP', async () => {
    const checker = fixed('NONE')
    await expect(assertPasswordMayBeSet({ password: 'senha123', role: 'CUSTOMER', acceptPasswordRisk: false, checker }))
      .rejects.toMatchObject({ code: 'PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED' })
    expect(checker.assess).not.toHaveBeenCalled()
  })

  it('throws the warning code for a PWNED HIBP result without acknowledgement', async () => {
    await expect(assertPasswordMayBeSet({ password: 'a-strong-unique-passphrase', role: 'CUSTOMER', acceptPasswordRisk: false, checker: fixed('PWNED') }))
      .rejects.toBeInstanceOf(PasswordPolicyError)
  })

  it('skips the external call and succeeds when the risk is acknowledged', async () => {
    const checker = fixed('PWNED')
    const result = await assertPasswordMayBeSet({ password: 'senha123', role: 'CUSTOMER', acceptPasswordRisk: true, checker })
    expect(result).toEqual({ normalizedPassword: 'senha123', acknowledgedRisk: true })
    expect(checker.assess).not.toHaveBeenCalled()
  })

  it('proceeds when HIBP is UNAVAILABLE', async () => {
    const result = await assertPasswordMayBeSet({ password: 'a-strong-unique-passphrase', role: 'CUSTOMER', acceptPasswordRisk: false, checker: fixed('UNAVAILABLE') })
    expect(result).toEqual({ normalizedPassword: 'a-strong-unique-passphrase', acknowledgedRisk: false })
  })

  it('returns the NFC password without trimming', async () => {
    const spaced = '  a-strong-unique-passphrase  '
    const result = await assertPasswordMayBeSet({ password: spaced, role: 'CUSTOMER', acceptPasswordRisk: false, checker: never })
    expect(result.normalizedPassword).toBe(spaced.normalize('NFC'))
  })
})
