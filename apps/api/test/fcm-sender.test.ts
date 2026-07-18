import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getFcmAccessToken, parseRetryAfter, sendFcmDataMessage } from '../src/push/fcm-sender'

const account = JSON.stringify({ client_email: 'service@example.invalid', private_key: '-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----' })
const fcmDetail = (errorCode: string) => JSON.stringify({
  error: { details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }] },
})

describe('FCM sender', () => {
  beforeEach(() => {
    vi.spyOn(crypto.subtle, 'importKey').mockResolvedValue({} as CryptoKey)
    vi.spyOn(crypto.subtle, 'sign').mockResolvedValue(new Uint8Array([1]).buffer)
  })

  afterEach(() => vi.restoreAllMocks())

  it('classifies OAuth config, success and retry independently', async () => {
    expect(await getFcmAccessToken(undefined)).toMatchObject({ kind: 'CONFIG' })
    expect(await getFcmAccessToken('{')).toMatchObject({ kind: 'CONFIG' })
    expect(await getFcmAccessToken(account, { fetch: vi.fn(async () => new Response('{"access_token":"bearer"}', { status: 200 })) })).toEqual({ kind: 'READY', bearer: 'bearer' })
    expect(await getFcmAccessToken(account, { fetch: vi.fn(async () => new Response('{}', { status: 401 })) })).toEqual({ kind: 'CONFIG', failureClass: 'OAUTH_401' })
    expect(await getFcmAccessToken(account, { fetch: vi.fn(async () => new Response('', { status: 503, headers: { 'Retry-After': '12' } })) })).toEqual({ kind: 'RETRY', failureClass: 'OAUTH_503', retryAfterMs: 12_000 })
    expect(await getFcmAccessToken(account, { fetch: vi.fn(async () => { throw new TypeError('network') }) })).toMatchObject({ kind: 'RETRY', failureClass: 'OAUTH_NETWORK' })
  })

  it('sends one data-only message and classifies structured target errors narrowly', async () => {
    const fetchMock = vi.fn(async (...args: [RequestInfo | URL, RequestInit?]) => {
      void args
      return new Response('{}', { status: 200 })
    })
    expect(await sendFcmDataMessage('project', 'bearer', 'fid_12345678', { data: { kind: 'ORDER_CANCELLED' }, urgency: 'normal' }, { fetch: fetchMock })).toEqual({ kind: 'SENT' })
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    expect(body.message).toEqual({ token: 'fid_12345678', data: { kind: 'ORDER_CANCELLED' }, webpush: { headers: { Urgency: 'normal' } } })
    expect(body.message).not.toHaveProperty('notification')

    expect(await sendFcmDataMessage('project', 'bearer', 'fid_12345678', { data: {} }, { fetch: vi.fn(async () => new Response(fcmDetail('UNREGISTERED'), { status: 404 })) })).toEqual({ kind: 'DISABLE_TARGET', failureClass: 'UNREGISTERED' })
    expect(await sendFcmDataMessage('project', 'bearer', 'fid_12345678', { data: {} }, { fetch: vi.fn(async () => new Response(fcmDetail('INVALID_ARGUMENT'), { status: 400 })) })).toEqual({ kind: 'DISABLE_TARGET', failureClass: 'INVALID_TARGET' })
    expect(await sendFcmDataMessage('project', 'bearer', 'fid_12345678', { data: {} }, { fetch: vi.fn(async () => new Response('{"error":{"status":"INVALID_ARGUMENT"}}', { status: 400 })) })).toEqual({ kind: 'CONFIG', failureClass: 'FCM_400' })
    expect(await sendFcmDataMessage('project', 'bearer', 'fid_12345678', { data: {} }, { fetch: vi.fn(async () => new Response('{}', { status: 404 })) })).toEqual({ kind: 'CONFIG', failureClass: 'FCM_404' })
    expect(await sendFcmDataMessage('project', 'bearer', 'fid_12345678', { data: {} }, { fetch: vi.fn(async () => new Response('{}', { status: 401 })) })).toEqual({ kind: 'CONFIG', failureClass: 'FCM_401' })
  })

  it('retries transport/status failures and bounds Retry-After', async () => {
    expect(await sendFcmDataMessage('project', 'bearer', 'fid_12345678', { data: {} }, { fetch: vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': '99999' } })) })).toEqual({ kind: 'RETRY', failureClass: 'FCM_429', retryAfterMs: 3_600_000 })
    expect(await sendFcmDataMessage('project', 'bearer', 'fid_12345678', { data: {} }, { fetch: vi.fn(async () => { throw new TypeError('network') }) })).toMatchObject({ kind: 'RETRY', failureClass: 'FCM_NETWORK' })
    expect(parseRetryAfter('-1')).toBeNull()
    expect(parseRetryAfter('bad')).toBeNull()
    expect(parseRetryAfter(new Date(11_000).toUTCString(), 1_000)).toBe(10_000)
  })

  it('does not log provider or credential material', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await getFcmAccessToken(account, { fetch: vi.fn(async () => new Response('{"secret":"provider-body"}', { status: 400 })) })
    await sendFcmDataMessage('project', 'bearer-secret', 'fid-secret', { data: {} }, { fetch: vi.fn(async () => new Response(fcmDetail('UNREGISTERED'), { status: 404 })) })
    expect(log).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })
})
