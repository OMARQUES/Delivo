import { createRoute, z } from '@hono/zod-openapi'
import { HTTPException } from 'hono/http-exception'
import {
  BrowserRefreshSchema,
  ChangePasswordSchema,
  ConfirmVerificationSchema,
  LoginSchema,
  RegisterSchema,
  ResetPasswordSchema,
  ResendVerificationSchema,
  SecuritySnapshotSchema,
  SessionIdParamSchema,
  StartRecoverySchema,
  StepUpInputSchema,
  StepUpResponseSchema,
  UpdateCustomerContactSchema,
  VerifyRecoverySchema,
} from '@delivery/shared/schemas'
import type { Context } from 'hono'
import { and, eq } from 'drizzle-orm'
import { createRouter } from '../app-factory'
import { authSessions, users } from '../db/schema'
import type { AppContext } from '../env'
import { createResendSender } from '../email/resend-sender'
import { resolveEmailConfig } from '../email/config'
import { dispatchOutboxById } from '../email/outbox.service'
import { authMiddleware, requireRole } from '../middleware/auth'
import { AuthError, loginUser, rotateRefreshToken } from '../services/auth.service'
import { SessionLifecycleError } from '../services/session-lifecycle.service'
import {
  PasswordRecoveryError,
  resetPassword,
  startPasswordRecovery,
  verifyPasswordRecovery,
} from '../services/password-recovery.service'
import {
  confirmEmailFlow,
  confirmationPurpose,
  RegistrationError,
  registrationFlowEmail,
  resendRegistrationVerification,
  startRegistration,
  type IdentityContext,
} from '../services/registration.service'
import {
  AccountActivationError,
  setupInitialPassword,
} from '../services/account-activation.service'
import { revokeSessionFamily } from '../services/security-session.service'
import {
  changePassword,
  isRecentlyAuthenticated,
  revokeAllUserSessionsForPrincipal,
  revokeOtherSession,
  securitySnapshot,
  SessionManagementError,
} from '../services/session-management.service'
import { createStepUpGrant, StepUpError } from '../services/session-step-up.service'
import { PostgresRateLimiter } from '../security/rate-limit'
import { browserClientForRole, type BrowserClientKind } from '../security/session-policy'
import { normalizeSessionDevice } from '../security/session-device'
import {
  assertCsrf,
  BrowserTransportError,
  type BrowserTransportCode,
  requireBrowserTransport,
} from '../security/browser-session'
import {
  clearedSessionCookies,
  csrfCookieName,
  refreshAndCsrfCookies,
  refreshCookieName,
  readSingleCookie,
  serializeSessionCookie,
} from '../security/session-cookie'
import {
  clearLoginFailures,
  protectLogin,
  protectRefresh,
  protectRegistration,
  recordLoginFailure,
} from '../security/auth-abuse'
import {
  protectCodeAttempt,
  protectCodeSend,
  protectRecoveryStart,
  protectRecoveryVerify,
  protectTicketUse,
} from '../security/identity-abuse'
import {
  CODE_INVALID_OR_EXPIRED_MESSAGE,
  EMAIL_DELIVERY_UNAVAILABLE_MESSAGE,
  FLOW_INVALID_OR_EXPIRED_MESSAGE,
  PASSWORD_POLICY_REJECTED_MESSAGE,
  PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED_MESSAGE,
  PASSWORD_SECURITY_UNAVAILABLE_MESSAGE,
  SecurityHttpError,
} from '../security/http'
import { resolvePasswordHashConfig, type PasswordHashConfig } from '../security/password-config'
import { PasswordPolicyError, PwnedPasswordsChecker, type PasswordSecurityContext } from '../security/pwned-passwords'

export const authRoutes = createRouter()

const GENERIC_TRANSPORT_MESSAGE: Record<BrowserTransportCode, string> = {
  BROWSER_TRANSPORT_REQUIRED: 'Origem não autorizada.',
  BROWSER_CLIENT_ROLE_MISMATCH: 'Origem não autorizada.',
  CSRF_INVALID: 'Requisição inválida.',
}

// Every /auth/* operation requires trusted browser transport (a private RPC entrypoint
// or the exact local proxy exception) plus an exact same-origin request. The trusted
// client kind is stashed for handlers that mint or clear cookies.
authRoutes.use('/auth/*', async (c, next) => {
  try {
    c.set('trustedBrowserClientKind', requireBrowserTransport(c))
  } catch (error) {
    rethrow(error)
  }
  await next()
})

function browserKind(c: Context<AppContext>): BrowserClientKind {
  const kind = c.get('trustedBrowserClientKind')
  if (!kind) throw new BrowserTransportError('BROWSER_TRANSPORT_REQUIRED')
  return kind
}

function assertPrincipalClientKind(c: Context<AppContext>, kind: BrowserClientKind): void {
  if (c.get('auth')?.clientKind !== kind) {
    throw new SecurityHttpError(403, 'BROWSER_CLIENT_ROLE_MISMATCH', GENERIC_TRANSPORT_MESSAGE.BROWSER_CLIENT_ROLE_MISMATCH)
  }
}

/**
 * A recently authenticated session performs a scoped operation without a grant;
 * otherwise a valid `X-Session-Step-Up` grant is required (returned so the service can
 * consume it in the mutation transaction). No recent auth and no grant → 428.
 */
function stepUpTokenForScopedOp(c: Context<AppContext>): string | undefined {
  const auth = c.get('auth')!
  if (isRecentlyAuthenticated(auth, new Date())) return undefined
  const grant = c.req.header('X-Session-Step-Up')?.trim()
  if (!grant) throw new SecurityHttpError(428, 'RECENT_AUTH_REQUIRED', 'Confirme sua identidade para continuar.')
  return grant
}

function appendSessionCookies(
  c: Context<AppContext>,
  kind: BrowserClientKind,
  session: { refreshToken: string; csrfToken: string; absoluteExpiresAt: Date },
  now = new Date(),
) {
  for (const cookie of refreshAndCsrfCookies(
    kind,
    { refresh: session.refreshToken, csrf: session.csrfToken },
    { expiresAt: session.absoluteExpiresAt, now },
  )) {
    c.header('Set-Cookie', cookie, { append: true })
  }
  c.header('Cache-Control', 'no-store')
}

const UserShape = z.object({
  id: z.string(),
  name: z.string(),
  role: z.enum(['CUSTOMER', 'STORE', 'DRIVER', 'ADMIN']),
  status: z.enum(['ACTIVE', 'PENDING_EMAIL', 'PENDING_APPROVAL', 'BLOCKED']),
  phone: z.string().nullable(),
  email: z.email(),
})
// Frozen browser session response — refresh/CSRF travel only in cookies, never JSON.
const TokenResponse = z.object({
  user: UserShape,
  accessToken: z.string(),
  accessExpiresAt: z.iso.datetime(),
})
const FlowShape = z.object({
  verificationId: z.uuid(),
  expiresAt: z.iso.datetime(),
  resendAt: z.iso.datetime(),
})
const ConfirmationShape = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('CUSTOMER_SESSION'), user: UserShape, accessToken: z.string(), accessExpiresAt: z.iso.datetime() }),
  z.object({ kind: z.literal('DRIVER_PENDING_APPROVAL'), user: UserShape }),
  z.object({ kind: z.literal('EMAIL_VERIFIED') }),
  z.object({
    kind: z.literal('PASSWORD_SETUP_REQUIRED'),
    passwordSetupTicket: z.string(),
    expiresAt: z.iso.datetime(),
  }),
])
const PasswordSetupSchema = z.object({
  passwordSetupTicket: z.string().min(40).max(512),
  newPassword: z.string().min(1).max(512), // estrutura por papel validada no servidor
  acceptPasswordRisk: z.boolean().optional().default(false),
}).strict()
const RecoveryFlowShape = z.object({
  recoveryId: z.uuid(),
  expiresAt: z.iso.datetime(),
})
const ResetTicketShape = z.object({
  resetTicket: z.string(),
  expiresAt: z.iso.datetime(),
})
const PasswordRiskWarningShape = z.object({
  error: z.literal(PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED_MESSAGE),
  code: z.literal('PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED'),
})
const PasswordSecurityUnavailableShape = z.object({
  error: z.literal(PASSWORD_SECURITY_UNAVAILABLE_MESSAGE),
  code: z.literal('PASSWORD_SECURITY_UNAVAILABLE'),
})
const PasswordRiskResponses = {
  409: {
    description: 'Senha conhecida requer confirmação explícita',
    content: { 'application/json': { schema: PasswordRiskWarningShape } },
  },
  503: {
    description: 'Configuração de senha indisponível',
    content: { 'application/json': { schema: PasswordSecurityUnavailableShape } },
  },
} as const
const PasswordSecurityUnavailableResponse = PasswordRiskResponses[503]

function rethrow(e: unknown): never {
  if (e instanceof BrowserTransportError) throw new SecurityHttpError(403, e.code, GENERIC_TRANSPORT_MESSAGE[e.code])
  if (e instanceof SessionLifecycleError) throw new SecurityHttpError(403, 'BROWSER_CLIENT_ROLE_MISMATCH', GENERIC_TRANSPORT_MESSAGE.BROWSER_CLIENT_ROLE_MISMATCH)
  if (e instanceof SessionManagementError) throw new HTTPException(409, { message: 'Use o encerramento da sessão atual.' })
  if (e instanceof StepUpError) {
    if (e.code === 'RATE_LIMITED') throw new SecurityHttpError(429, 'RATE_LIMITED', 'Muitas tentativas. Tente novamente mais tarde.', e.retryAfterSeconds)
    throw new SecurityHttpError(e.status === 401 ? 401 : 403, e.status === 401 ? 'SESSION_INVALID' : 'STEP_UP_INVALID', 'Verificação adicional inválida.')
  }
  if (e instanceof AuthError) {
    if (e.code === 'CSRF_INVALID') throw new SecurityHttpError(403, 'CSRF_INVALID', GENERIC_TRANSPORT_MESSAGE.CSRF_INVALID)
    if (e.code === 'REFRESH_CONCURRENT') throw new SecurityHttpError(409, 'REFRESH_CONCURRENT', 'Sessão sendo renovada em outra aba.')
    if (e.code === 'STEP_UP_INVALID') throw new SecurityHttpError(403, 'STEP_UP_INVALID', 'Verificação adicional inválida.')
    if (e.code === 'CURRENT_PASSWORD_INVALID') throw new SecurityHttpError(403, 'STEP_UP_INVALID', 'Senha atual incorreta.')
    throw new HTTPException(e.status, { message: e.message })
  }
  if (e instanceof RegistrationError) {
    const message = e.code === 'CODE_INVALID_OR_EXPIRED'
      ? CODE_INVALID_OR_EXPIRED_MESSAGE
      : FLOW_INVALID_OR_EXPIRED_MESSAGE
    throw new SecurityHttpError(400, e.code, message)
  }
  if (e instanceof PasswordRecoveryError) {
    const message = e.code === 'CODE_INVALID_OR_EXPIRED'
      ? CODE_INVALID_OR_EXPIRED_MESSAGE
      : e.code === 'PASSWORD_POLICY_REJECTED'
        ? PASSWORD_POLICY_REJECTED_MESSAGE
        : FLOW_INVALID_OR_EXPIRED_MESSAGE
    throw new SecurityHttpError(400, e.code, message)
  }
  if (e instanceof AccountActivationError) {
    const message = e.code === 'CODE_INVALID_OR_EXPIRED'
      ? CODE_INVALID_OR_EXPIRED_MESSAGE
      : e.code === 'PASSWORD_POLICY_REJECTED'
        ? PASSWORD_POLICY_REJECTED_MESSAGE
        : FLOW_INVALID_OR_EXPIRED_MESSAGE
    throw new SecurityHttpError(400, e.code, message)
  }
  if (e instanceof PasswordPolicyError) {
    // Aviso anulável (409, genérico — sem origem/contagem) vs rejeição estrutural (400).
    if (e.code === 'PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED') {
      throw new SecurityHttpError(409, e.code, PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED_MESSAGE)
    }
    throw new SecurityHttpError(400, 'PASSWORD_POLICY_REJECTED', PASSWORD_POLICY_REJECTED_MESSAGE)
  }
  throw e
}

/** SEC-PASSWORD-01: resolve o pepper (fail-closed 503) antes de qualquer resposta dependente de conta. */
function passwordHashConfig(c: Context<AppContext>): PasswordHashConfig {
  try {
    return resolvePasswordHashConfig(c.env.PASSWORD_PEPPER_V1)
  } catch {
    throw new SecurityHttpError(503, 'PASSWORD_SECURITY_UNAVAILABLE', PASSWORD_SECURITY_UNAVAILABLE_MESSAGE)
  }
}

function passwordSecurity(c: Context<AppContext>): PasswordSecurityContext {
  return { hash: passwordHashConfig(c), riskChecker: new PwnedPasswordsChecker() }
}

function requireAuthCodeSecret(c: Context<AppContext>): string {
  const secret = c.env.AUTH_CODE_SECRET?.trim()
  if (!secret) {
    throw new SecurityHttpError(503, 'EMAIL_DELIVERY_UNAVAILABLE', EMAIL_DELIVERY_UNAVAILABLE_MESSAGE)
  }
  return secret
}

function identityContext(c: Context<AppContext>, authCodeSecret: string): IdentityContext {
  return {
    authCodeSecret,
    jwtSecret: c.env.JWT_SECRET,
    requestId: c.get('requestId'),
  }
}

function emailDelivery(c: Context<AppContext>) {
  try {
    const config = resolveEmailConfig(c.env)
    return { config, authCodeSecret: requireAuthCodeSecret(c) }
  } catch (error) {
    if (error instanceof SecurityHttpError) throw error
    throw new SecurityHttpError(503, 'EMAIL_DELIVERY_UNAVAILABLE', EMAIL_DELIVERY_UNAVAILABLE_MESSAGE)
  }
}

function syntheticRateLimitEmail(verificationId: string): string {
  return `flow-${verificationId}@invalid.local`
}

authRoutes.openapi(
  createRoute({
    method: 'patch',
    path: '/auth/me/contact',
    middleware: [authMiddleware, requireRole('CUSTOMER')] as const,
    request: { body: { content: { 'application/json': { schema: UpdateCustomerContactSchema } } } },
    responses: {
      200: {
        description: 'Contato atualizado',
        content: { 'application/json': { schema: z.object({ phone: z.string().nullable() }) } },
      },
    },
  }),
  async (c) => {
    const input = c.req.valid('json')
    assertPrincipalClientKind(c, browserKind(c))
    const [updated] = await c.get('db')
      .update(users)
      .set({ phone: input.phone })
      .where(and(
        eq(users.id, c.get('auth')!.sub),
        eq(users.role, 'CUSTOMER'),
      ))
      .returning({ phone: users.phone })
    if (!updated) throw new HTTPException(404, { message: 'Conta não encontrada' })
    return c.json({ phone: updated.phone }, 200)
  },
)

authRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/auth/recovery/start',
    request: { body: { content: { 'application/json': { schema: StartRecoverySchema } } } },
    responses: {
      202: {
        description: 'Recuperação iniciada',
        content: { 'application/json': { schema: RecoveryFlowShape } },
      },
    },
  }),
  async (c) => {
    const input = c.req.valid('json')
    await protectRecoveryStart(c, input.email, input.turnstileToken)
    const email = emailDelivery(c)
    const started = await startPasswordRecovery(
      c.get('db'),
      input.email,
      identityContext(c, email.authCodeSecret),
    ).catch(rethrow)
    if (started.outboxId) {
      await dispatchOutboxById(
        c.get('db'),
        createResendSender(email.config),
        c.env,
        started.outboxId,
      ).catch(() => undefined)
    }
    return c.json(started.response, 202)
  },
)

authRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/auth/recovery/verify',
    request: { body: { content: { 'application/json': { schema: VerifyRecoverySchema } } } },
    responses: {
      200: {
        description: 'Código confirmado',
        content: { 'application/json': { schema: ResetTicketShape } },
      },
    },
  }),
  async (c) => {
    const input = c.req.valid('json')
    await protectRecoveryVerify(c, input.recoveryId)
    const result = await verifyPasswordRecovery(
      c.get('db'),
      input.recoveryId,
      input.code,
      identityContext(c, requireAuthCodeSecret(c)),
    ).catch(rethrow)
    return c.json(result, 200)
  },
)

authRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/auth/recovery/reset',
    request: { body: { content: { 'application/json': { schema: ResetPasswordSchema } } } },
    responses: { 204: { description: 'Senha alterada' }, ...PasswordRiskResponses },
  }),
  async (c) => {
    const input = c.req.valid('json')
    const security = passwordSecurity(c)
    await protectTicketUse(c, input.resetTicket)
    await resetPassword(
      c.get('db'),
      input.resetTicket,
      input.newPassword,
      identityContext(c, requireAuthCodeSecret(c)),
      security,
      input.acceptPasswordRisk,
    ).catch(rethrow)
    return c.body(null, 204)
  },
)

authRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/auth/register',
    request: { body: { content: { 'application/json': { schema: RegisterSchema } } } },
    responses: {
      202: { description: 'Verificação iniciada', content: { 'application/json': { schema: FlowShape } } },
      ...PasswordRiskResponses,
    },
  }),
  async (c) => {
    const input = c.req.valid('json')
    const security = passwordSecurity(c)
    await protectRegistration(c, input)
    const email = emailDelivery(c)
    const started = await startRegistration(c.get('db'), input, identityContext(c, email.authCodeSecret), security)
      .catch(rethrow)
    if (started.outboxId) {
      await dispatchOutboxById(
        c.get('db'),
        createResendSender(email.config),
        c.env,
        started.outboxId,
      ).catch(() => undefined)
    }
    return c.json(started.response, 202)
  },
)

authRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/auth/verification/confirm',
    request: { body: { content: { 'application/json': { schema: ConfirmVerificationSchema } } } },
    responses: { 200: { description: 'Email confirmado', content: { 'application/json': { schema: ConfirmationShape } } } },
  }),
  async (c) => {
    const input = c.req.valid('json')
    const purpose = await confirmationPurpose(c.get('db'), input.verificationId)
    await protectCodeAttempt(c, purpose ?? 'REGISTRATION_VERIFY', input.verificationId)
    const result = await confirmEmailFlow(
      c.get('db'),
      input,
      identityContext(c, requireAuthCodeSecret(c)),
    ).catch(rethrow)
    if (result.kind === 'CUSTOMER_SESSION') {
      const kind = browserKind(c)
      if (browserClientForRole(result.user.role) !== kind) {
        throw new SecurityHttpError(403, 'BROWSER_CLIENT_ROLE_MISMATCH', GENERIC_TRANSPORT_MESSAGE.BROWSER_CLIENT_ROLE_MISMATCH)
      }
      appendSessionCookies(c, kind, result.session)
      return c.json({
        kind: 'CUSTOMER_SESSION' as const,
        user: result.user,
        accessToken: result.session.accessToken,
        accessExpiresAt: result.session.accessExpiresAt.toISOString(),
      }, 200)
    }
    return c.json(result, 200)
  },
)

authRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/auth/password-setup',
    request: { body: { content: { 'application/json': { schema: PasswordSetupSchema } } } },
    responses: { 204: { description: 'Senha inicial configurada' }, ...PasswordRiskResponses },
  }),
  async (c) => {
    const input = c.req.valid('json')
    const security = passwordSecurity(c)
    await protectTicketUse(c, input.passwordSetupTicket)
    await setupInitialPassword(
      c.get('db'),
      input.passwordSetupTicket,
      input.newPassword,
      identityContext(c, requireAuthCodeSecret(c)),
      security,
      input.acceptPasswordRisk,
    ).catch(rethrow)
    return c.body(null, 204)
  },
)

authRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/auth/verification/resend',
    request: { body: { content: { 'application/json': { schema: ResendVerificationSchema } } } },
    responses: { 202: { description: 'Reenvio processado', content: { 'application/json': { schema: FlowShape } } } },
  }),
  async (c) => {
    const input = c.req.valid('json')
    const flowEmail = await registrationFlowEmail(c.get('db'), input.verificationId)
    await protectCodeSend(
      c,
      'REGISTRATION_VERIFY',
      flowEmail ?? syntheticRateLimitEmail(input.verificationId),
      input.verificationId,
      input.turnstileToken,
    )
    const email = emailDelivery(c)
    const resent = await resendRegistrationVerification(
      c.get('db'),
      input,
      identityContext(c, email.authCodeSecret),
    ).catch(rethrow)
    if (resent.outboxId) {
      await dispatchOutboxById(
        c.get('db'),
        createResendSender(email.config),
        c.env,
        resent.outboxId,
      ).catch(() => undefined)
    }
    return c.json({
      verificationId: resent.verificationId,
      expiresAt: resent.expiresAt,
      resendAt: resent.resendAt,
    }, 202)
  },
)

authRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/auth/login',
    request: { body: { content: { 'application/json': { schema: LoginSchema } } } },
    responses: {
      200: { description: 'OK', content: { 'application/json': { schema: TokenResponse } } },
      503: PasswordSecurityUnavailableResponse,
    },
  }),
  async (c) => {
    const input = c.req.valid('json')
    const kind = browserKind(c)
    const config = passwordHashConfig(c)
    await protectLogin(c, input)
    try {
      const now = new Date()
      const result = await loginUser(c.get('db'), input, c.env.JWT_SECRET, config, {
        clientKind: kind,
        device: normalizeSessionDevice(c.req.header('User-Agent')),
        requestId: c.get('requestId'),
      })
      await clearLoginFailures(c, input.email)
      appendSessionCookies(c, kind, result, now)
      return c.json({ user: result.user, accessToken: result.accessToken, accessExpiresAt: result.accessExpiresAt.toISOString() }, 200)
    } catch (e) {
      if (e instanceof AuthError && e.status === 401) await recordLoginFailure(c, input.email)
      rethrow(e)
    }
  },
)

function clearKindCookies(c: Context<AppContext>, kind: BrowserClientKind) {
  for (const cookie of clearedSessionCookies(kind)) c.header('Set-Cookie', cookie, { append: true })
  c.header('Cache-Control', 'no-store')
}

/** Load the authenticated session's stored CSRF hash and validate the request's CSRF. */
async function assertSessionCsrf(c: Context<AppContext>, kind: BrowserClientKind, sessionId: string) {
  const [row] = await c.get('db')
    .select({ csrfTokenHash: authSessions.csrfTokenHash })
    .from(authSessions)
    .where(eq(authSessions.id, sessionId))
    .limit(1)
  if (!row) throw new BrowserTransportError('CSRF_INVALID')
  await assertCsrf(c, kind, row.csrfTokenHash)
}

authRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/auth/refresh',
    request: { body: { content: { 'application/json': { schema: BrowserRefreshSchema } } } },
    responses: { 200: { description: 'OK', content: { 'application/json': { schema: TokenResponse } } } },
  }),
  async (c) => {
    const kind = browserKind(c)
    const raw = readSingleCookie(c.req.header('Cookie'), refreshCookieName(kind))
    const csrfCookie = readSingleCookie(c.req.header('Cookie'), csrfCookieName(kind))
    const csrfHeader = c.req.header('X-CSRF-Token')?.trim()
    if (!raw) {
      clearKindCookies(c, kind)
      throw new SecurityHttpError(401, 'SESSION_INVALID', 'Sessão inválida ou expirada.')
    }
    if (!csrfCookie || !csrfHeader || csrfCookie !== csrfHeader) {
      throw new SecurityHttpError(403, 'CSRF_INVALID', GENERIC_TRANSPORT_MESSAGE.CSRF_INVALID)
    }
    await protectRefresh(c, raw)
    try {
      const now = new Date()
      const result = await rotateRefreshToken(c.get('db'), raw, c.env.JWT_SECRET, now, csrfHeader)
      // Rotate only the refresh cookie; the session-bound CSRF cookie is unchanged.
      c.header('Set-Cookie', serializeSessionCookie(
        refreshCookieName(kind),
        result.refreshToken,
        { expiresAt: result.absoluteExpiresAt, now, httpOnly: true },
      ), { append: true })
      c.header('Cache-Control', 'no-store')
      return c.json({ user: result.user, accessToken: result.accessToken, accessExpiresAt: result.accessExpiresAt.toISOString() }, 200)
    } catch (e) {
      // REFRESH_CONCURRENT: 409, no Set-Cookie at all. Other failures clear this
      // client's cookies. Never falsely clear on a benign concurrent race.
      if (e instanceof AuthError && e.code === 'REFRESH_CONCURRENT') rethrow(e)
      if (e instanceof AuthError) clearKindCookies(c, kind)
      rethrow(e)
    }
  },
)

authRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/auth/logout',
    middleware: [authMiddleware] as const,
    responses: { 204: { description: 'Sessão encerrada' } },
  }),
  async (c) => {
    const kind = browserKind(c)
    const auth = c.get('auth')!
    assertPrincipalClientKind(c, kind)
    await assertSessionCsrf(c, kind, auth.sessionId).catch(rethrow)
    // Durably revoke first; only clear cookies after a confirmed server revocation.
    await revokeSessionFamily(c.get('db'), auth.sessionFamilyId).catch(() => {
      throw new SecurityHttpError(503, 'SESSION_REVOCATION_UNAVAILABLE', 'Serviço indisponível. Tente novamente.')
    })
    clearKindCookies(c, kind)
    return c.body(null, 204)
  },
)

authRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/auth/logout-all',
    middleware: [authMiddleware] as const,
    responses: { 204: { description: 'Todas as sessões encerradas' } },
  }),
  async (c) => {
    const kind = browserKind(c)
    const auth = c.get('auth')!
    assertPrincipalClientKind(c, kind)
    await assertSessionCsrf(c, kind, auth.sessionId).catch(rethrow)
    const stepUpToken = stepUpTokenForScopedOp(c)
    try {
      await revokeAllUserSessionsForPrincipal(c.get('db'), auth, {
        stepUpToken, requestId: c.get('requestId'), now: new Date(),
      })
    } catch (e) {
      if (e instanceof AuthError || e instanceof SecurityHttpError) rethrow(e)
      throw new SecurityHttpError(503, 'SESSION_REVOCATION_UNAVAILABLE', 'Serviço indisponível. Tente novamente.')
    }
    clearKindCookies(c, kind)
    return c.body(null, 204)
  },
)

authRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/auth/me',
    middleware: [authMiddleware] as const,
    responses: {
      200: {
        description: 'Usuário atual',
        content: { 'application/json': { schema: z.object({ sub: z.string(), role: z.string(), name: z.string() }) } },
      },
    },
  }),
  (c) => {
    const auth = c.get('auth')!
    assertPrincipalClientKind(c, browserKind(c))
    return c.json({ sub: auth.sub, role: auth.role, name: auth.name }, 200)
  },
)

authRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/auth/security',
    middleware: [authMiddleware] as const,
    responses: { 200: { description: 'Estado de segurança', content: { 'application/json': { schema: SecuritySnapshotSchema } } } },
  }),
  async (c) => {
    const auth = c.get('auth')!
    assertPrincipalClientKind(c, browserKind(c))
    const snapshot = await securitySnapshot(c.get('db'), auth, new Date())
    c.header('Cache-Control', 'no-store')
    return c.json(snapshot, 200)
  },
)

authRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/auth/step-up',
    middleware: [authMiddleware] as const,
    request: { body: { content: { 'application/json': { schema: StepUpInputSchema } } } },
    responses: { 200: { description: 'Verificação concedida', content: { 'application/json': { schema: StepUpResponseSchema } } } },
  }),
  async (c) => {
    const auth = c.get('auth')!
    const kind = browserKind(c)
    assertPrincipalClientKind(c, kind)
    await assertSessionCsrf(c, kind, auth.sessionId).catch(rethrow)
    const input = c.req.valid('json')
    const grant = await createStepUpGrant(c.get('db'), {
      userId: auth.sub,
      sessionId: auth.sessionId,
      tokenVersion: auth.tokenVersion,
      purpose: input.purpose,
      currentPassword: input.currentPassword,
      config: passwordHashConfig(c),
      rateLimiter: new PostgresRateLimiter(c.get('db'), c.env.RATE_LIMIT_HMAC_SECRET),
      requestId: c.get('requestId'),
    }).catch(rethrow)
    c.header('Cache-Control', 'no-store')
    return c.json({ stepUpToken: grant.stepUpToken, expiresAt: grant.expiresAt.toISOString(), purpose: grant.purpose }, 200)
  },
)

authRoutes.openapi(
  createRoute({
    method: 'delete',
    path: '/auth/sessions/{sessionId}',
    middleware: [authMiddleware] as const,
    request: { params: SessionIdParamSchema },
    responses: { 204: { description: 'Sessão revogada (ou no-op não enumerável)' } },
  }),
  async (c) => {
    const auth = c.get('auth')!
    const kind = browserKind(c)
    assertPrincipalClientKind(c, kind)
    await assertSessionCsrf(c, kind, auth.sessionId).catch(rethrow)
    const { sessionId } = c.req.valid('param')
    const stepUpToken = stepUpTokenForScopedOp(c)
    await revokeOtherSession(c.get('db'), auth, {
      targetSessionId: sessionId, stepUpToken, requestId: c.get('requestId'), now: new Date(),
    }).catch(rethrow)
    return c.body(null, 204)
  },
)

authRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/auth/password/change',
    middleware: [authMiddleware] as const,
    request: { body: { content: { 'application/json': { schema: ChangePasswordSchema } } } },
    responses: {
      200: { description: 'Senha alterada', content: { 'application/json': { schema: TokenResponse } } },
      ...PasswordRiskResponses,
    },
  }),
  async (c) => {
    const auth = c.get('auth')!
    const kind = browserKind(c)
    assertPrincipalClientKind(c, kind)
    await assertSessionCsrf(c, kind, auth.sessionId).catch(rethrow)
    const input = c.req.valid('json')
    const now = new Date()
    const result = await changePassword(c.get('db'), auth, {
      currentPassword: input.currentPassword,
      newPassword: input.newPassword,
      acceptPasswordRisk: input.acceptPasswordRisk,
      security: passwordSecurity(c),
      clientKind: kind,
      device: normalizeSessionDevice(c.req.header('User-Agent')),
      secret: c.env.JWT_SECRET,
      requestId: c.get('requestId'),
      now,
    }).catch(rethrow)
    appendSessionCookies(c, kind, result.session, now)
    return c.json({ user: result.user, accessToken: result.session.accessToken, accessExpiresAt: result.session.accessExpiresAt.toISOString() }, 200)
  },
)
