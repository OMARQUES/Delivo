import { createRoute, z } from '@hono/zod-openapi'
import { HTTPException } from 'hono/http-exception'
import {
  ConfirmVerificationSchema,
  LoginSchema,
  RefreshSchema,
  RegisterSchema,
  ResetPasswordSchema,
  ResendVerificationSchema,
  StartRecoverySchema,
  UpdateCustomerContactSchema,
  VerifyRecoverySchema,
} from '@delivery/shared/schemas'
import type { Context } from 'hono'
import { and, eq } from 'drizzle-orm'
import { createRouter } from '../app-factory'
import { users } from '../db/schema'
import type { AppContext } from '../env'
import { createResendSender } from '../email/resend-sender'
import { resolveEmailConfig } from '../email/config'
import { dispatchOutboxById } from '../email/outbox.service'
import { authMiddleware, requireRole } from '../middleware/auth'
import { AuthError, loginUser, rotateRefreshToken } from '../services/auth.service'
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
import { revokeAllSessions, revokeSessionFamily } from '../services/security-session.service'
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

const UserShape = z.object({
  id: z.string(),
  name: z.string(),
  role: z.enum(['CUSTOMER', 'STORE', 'DRIVER', 'ADMIN']),
  status: z.enum(['ACTIVE', 'PENDING_EMAIL', 'PENDING_APPROVAL', 'BLOCKED']),
  phone: z.string().nullable(),
  email: z.email(),
})
const TokenResponse = z.object({
  user: UserShape,
  accessToken: z.string(),
  refreshToken: z.string(),
})
const FlowShape = z.object({
  verificationId: z.uuid(),
  expiresAt: z.iso.datetime(),
  resendAt: z.iso.datetime(),
})
const ConfirmationShape = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('CUSTOMER_SESSION'), user: UserShape, accessToken: z.string(), refreshToken: z.string() }),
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
  if (e instanceof AuthError) throw new HTTPException(e.status, { message: e.message })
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
    const config = passwordHashConfig(c)
    await protectLogin(c, input)
    try {
      const result = await loginUser(c.get('db'), input, c.env.JWT_SECRET, config)
      await clearLoginFailures(c, input.email)
      return c.json(result, 200)
    } catch (e) {
      if (e instanceof AuthError && e.status === 401) await recordLoginFailure(c, input.email)
      rethrow(e)
    }
  },
)

authRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/auth/refresh',
    request: { body: { content: { 'application/json': { schema: RefreshSchema } } } },
    responses: { 200: { description: 'OK', content: { 'application/json': { schema: TokenResponse } } } },
  }),
  async (c) => {
    const { refreshToken } = c.req.valid('json')
    await protectRefresh(c, refreshToken)
    const result = await rotateRefreshToken(c.get('db'), refreshToken, c.env.JWT_SECRET).catch(rethrow)
    return c.json(result, 200)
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
    await revokeSessionFamily(c.get('db'), c.get('auth')!.sessionFamilyId)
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
    await revokeAllSessions(c.get('db'), c.get('auth')!.sub)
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
    return c.json({ sub: auth.sub, role: auth.role, name: auth.name }, 200)
  },
)
