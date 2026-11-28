import type { Db } from './db/client'
import type { LivePrincipal } from './services/security-session.service'
import type { BrowserClientKind } from './security/session-policy'

type PlatformBindings = Pick<CloudflareBindings, 'HYPERDRIVE' | 'BUCKET' | 'EVIDENCE_BUCKET' | 'IMAGES'>

export type Env = PlatformBindings & {
  APP_ENV: 'local' | 'staging' | 'production'
  JWT_SECRET: string
  /** SEC-PASSWORD-01: pepper de senha (base64url de 32 bytes). Segredo, nunca em vars; ausente/malformado = 503 fail-closed. */
  PASSWORD_PEPPER_V1: string
  /** ORDER-HANDOFF-02: segredo HMAC do handoff (base64url canônico, >= 32 bytes). Segredo, nunca em vars; ausente/malformado = 503 fail-closed apenas nas operações de handoff. */
  HANDOFF_CODE_SECRET?: string
  RATE_LIMIT_HMAC_SECRET: string
  TURNSTILE_SECRET_KEY: string
  TURNSTILE_EXPECTED_HOSTNAMES: string
  /** Public CORS allowlist (union of both browser hosts). Not used to trust a browser session. */
  ALLOWED_ORIGINS: string
  /**
   * SEC-SESSIONS-01: per-client-kind exact-origin allowlists. Each private browser
   * entrypoint trusts ONLY its own host, so the Web entrypoint cannot accept a Driver
   * origin and vice versa even though both hosts appear in ALLOWED_ORIGINS. Absent =
   * fail closed (no origin trusted) outside the explicit local exception.
   */
  WEB_ALLOWED_ORIGINS?: string
  DRIVER_ALLOWED_ORIGINS?: string
  RESEND_API_KEY?: string
  AUTH_CODE_SECRET?: string
  EMAIL_FROM?: string
  PUBLIC_WEB_URL?: string
  EMAIL_ALLOWED_RECIPIENTS?: string
  FIREBASE_PROJECT_ID?: string
  FIREBASE_SERVICE_ACCOUNT?: string
  MP_ACCESS_TOKEN?: string
  MP_PUBLIC_KEY?: string
  MP_WEBHOOK_SECRET?: string
  MP_APPLICATION_ID?: string
  MP_ACCOUNT_ID?: string
  MP_LIVE_MODE?: 'true' | 'false'
  /** Local sandbox only: official Mercado Pago automatic PIX approval fixture. */
  MP_TEST_PIX_SCENARIO?: 'APRO'
  /** Sandbox: força o email do comprador de TESTE (MP recusa emails reais com credencial de teste). Vazio em produção. */
  MP_TEST_PAYER_EMAIL?: string
  /** URL pública da API (webhook). Vazio em dev sem tunnel. */
  PUBLIC_API_URL?: string
  /** SEC-MEDIA-01: retenção da evidência de devolução em dias (ausente = 90; inválido = fail closed). */
  RETURN_EVIDENCE_RETENTION_DAYS?: string
  /** SEC-UPLOAD-01: quota pública por Store em bytes (ausente = 512 MiB; inválido = fail closed). */
  PUBLIC_MEDIA_QUOTA_BYTES?: string
  /** SEC-UPLOAD-01: quota privada de evidência por Store em bytes (ausente = 5 GiB; inválido = fail closed). */
  PRIVATE_EVIDENCE_QUOTA_BYTES?: string
  /**
   * OPS-EXCEPTIONS-01: geofence enforcement switch for incident location proofs.
   * Resolver semantics: absent => true; production => true regardless of value;
   * 'false' is honored only in local/staging. Never disables enforcement in production.
   */
  INCIDENT_GEOFENCE_ENFORCEMENT?: string
}

export type AppContext = {
  Bindings: Env
  Variables: {
    db: Db
    requestId: string
    auth?: LivePrincipal
    /** Injected by the private Web/Driver RPC entrypoints; never from a public header. */
    trustedBrowserClientKind?: BrowserClientKind
  }
}
