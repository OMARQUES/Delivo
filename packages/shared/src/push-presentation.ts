import type { PushLifecycleResult } from './push-lifecycle'

export type PushPresentationState =
  | 'active'
  | 'permission-required'
  | 'permission-blocked'
  | 'unsupported'
  | 'unconfigured'
  | 'push-service-unavailable'
  | 'service-failed'
  | 'registration-failed'

export type PushPresentation = { state: PushPresentationState; canRetry: boolean }

export function presentPushResult(
  result: PushLifecycleResult,
  configured: boolean,
): PushPresentation {
  if (result === 'ok') return { state: 'active', canRetry: false }
  if (result === 'denied') return { state: 'permission-blocked', canRetry: false }
  if (result === 'unsupported') return { state: 'unsupported', canRetry: false }
  if (result === 'push-service-unavailable') return { state: result, canRetry: true }
  if (result === 'backend-failed') return { state: 'service-failed', canRetry: true }
  if (result === 'registration-failed') return { state: result, canRetry: true }
  return configured
    ? { state: 'permission-required', canRetry: true }
    : { state: 'unconfigured', canRetry: false }
}

const PUSH_COPY: Record<PushPresentationState, string> = {
  active: 'Alertas ativados.',
  'permission-required': 'Ative os alertas para receber avisos em segundo plano.',
  'permission-blocked': 'Alertas bloqueados. Permita notificações nas configurações do navegador e recarregue a página.',
  unsupported: 'Este navegador não suporta alertas.',
  unconfigured: 'Alertas ainda não configurados.',
  'push-service-unavailable': 'O serviço de notificações do navegador está indisponível. Ative o serviço Push nas configurações ou use um navegador compatível.',
  'service-failed': 'Não foi possível salvar este navegador para alertas. Tente novamente.',
  'registration-failed': 'Não foi possível ativar alertas. Tente novamente.',
}

export function pushPresentationMessage(state: PushPresentationState): string {
  return PUSH_COPY[state]
}
