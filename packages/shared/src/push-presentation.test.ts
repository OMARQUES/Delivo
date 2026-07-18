import { describe, expect, it } from 'vitest'
import { presentPushResult, pushPresentationMessage } from './push-presentation'

describe('presentPushResult', () => {
  it('maps every outcome to stable safe UI state', () => {
    expect(presentPushResult('ok', true)).toEqual({ state: 'active', canRetry: false })
    expect(presentPushResult('denied', true)).toEqual({ state: 'permission-blocked', canRetry: false })
    expect(presentPushResult('unsupported', true)).toEqual({ state: 'unsupported', canRetry: false })
    expect(presentPushResult('push-service-unavailable', true)).toEqual({ state: 'push-service-unavailable', canRetry: true })
    expect(presentPushResult('backend-failed', true)).toEqual({ state: 'service-failed', canRetry: true })
    expect(presentPushResult('registration-failed', true)).toEqual({ state: 'registration-failed', canRetry: true })
    expect(presentPushResult('off', false)).toEqual({ state: 'unconfigured', canRetry: false })
    expect(presentPushResult('off', true)).toEqual({ state: 'permission-required', canRetry: true })
  })

  it('uses exact safe copy for every presentation state', () => {
    const expected = {
      active: 'Alertas ativados.',
      'permission-required': 'Ative os alertas para receber avisos em segundo plano.',
      'permission-blocked': 'Alertas bloqueados. Permita notificações nas configurações do navegador e recarregue a página.',
      unsupported: 'Este navegador não suporta alertas.',
      unconfigured: 'Alertas ainda não configurados.',
      'push-service-unavailable': 'O serviço de notificações do navegador está indisponível. Ative o serviço Push nas configurações ou use um navegador compatível.',
      'service-failed': 'Não foi possível salvar este navegador para alertas. Tente novamente.',
      'registration-failed': 'Não foi possível ativar alertas. Tente novamente.',
    } as const
    for (const [state, message] of Object.entries(expected)) {
      expect(pushPresentationMessage(state as keyof typeof expected)).toBe(message)
      expect(message).not.toMatch(/AbortError|provider|fid|token/i)
    }
  })
})
