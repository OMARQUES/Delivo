import { z } from 'zod'
import { passwordStructureIssue, type PasswordRole } from './password-policy'

/** Remove tudo que não é dígito — telefone BR armazenado como dígitos */
export function normalizePhone(raw: string): string {
  return raw.replace(/\D/g, '')
}

const TurnstileTokenValueSchema = z.string().trim().min(1).max(2048)

export const TurnstileTokenSchema = TurnstileTokenValueSchema.optional()

export const NormalizedEmail: z.ZodType<string> = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email())

const PhoneSchema = z
  .string()
  .regex(/^[0-9+().\s-]+$/, 'Invalid phone characters')
  .transform(normalizePhone)
  .refine((phone) => phone.length >= 10 && phone.length <= 13, 'Invalid phone')

// SEC-PASSWORD-01: só falhas estruturais obrigatórias no schema (comprimento/Unicode).
// Risco local/HIBP é AVISO anulável, avaliado no servidor via assertPasswordMayBeSet.
function registrationPasswordSchema(role: PasswordRole) {
  return z
    .string()
    .max(512) // limite de sanidade antes da contagem por code points
    .superRefine((password, context) => {
      const issue = passwordStructureIssue(password, role)
      if (issue) context.addIssue({ code: 'custom', message: issue })
    })
}

// SEC-PASSWORD-01: aceite explícito e efêmero do aviso de risco; ausente = false.
const AcceptPasswordRisk = z.boolean().optional().default(false)

const RegistrationBase = z.object({
  name: z.string().trim().min(2).max(120),
  email: NormalizedEmail,
  acceptedTerms: z.literal(true),
  turnstileToken: TurnstileTokenValueSchema,
  acceptPasswordRisk: AcceptPasswordRisk,
})

const CustomerRegistration = RegistrationBase.extend({
  role: z.literal('CUSTOMER'),
  phone: PhoneSchema.optional(),
  password: registrationPasswordSchema('CUSTOMER'),
}).strict()

const DriverRegistration = RegistrationBase.extend({
  role: z.literal('DRIVER'),
  phone: PhoneSchema,
  password: registrationPasswordSchema('DRIVER'),
}).strict()

export const StartRegistrationSchema = z.discriminatedUnion('role', [
  CustomerRegistration,
  DriverRegistration,
])

export type StartRegistrationInput = z.infer<typeof StartRegistrationSchema>

export const ConfirmVerificationSchema = z
  .object({
    verificationId: z.uuid(),
    code: z.string().regex(/^\d{6}$/),
  })
  .strict()

export const ResendVerificationSchema = z
  .object({
    verificationId: z.uuid(),
    turnstileToken: TurnstileTokenSchema,
  })
  .strict()

export const RegisterSchema = StartRegistrationSchema
export type RegisterInput = z.infer<typeof RegisterSchema>

export const LoginSchema = z.object({
  email: NormalizedEmail,
  password: z.string().min(1).max(128),
  turnstileToken: TurnstileTokenSchema,
}).strict()
export type LoginInput = z.infer<typeof LoginSchema>

export const StartRecoverySchema = z.object({
  email: NormalizedEmail,
  turnstileToken: TurnstileTokenValueSchema,
}).strict()
export type StartRecoveryInput = z.infer<typeof StartRecoverySchema>

export const VerifyRecoverySchema = z.object({
  recoveryId: z.uuid(),
  code: z.string().regex(/^\d{6}$/),
}).strict()
export type VerifyRecoveryInput = z.infer<typeof VerifyRecoverySchema>

export const ResetPasswordSchema = z.object({
  resetTicket: z.string().min(40).max(512),
  newPassword: z.string().min(1).max(512), // estrutura por papel validada no servidor
  acceptPasswordRisk: AcceptPasswordRisk,
}).strict()
export type ResetPasswordInput = z.infer<typeof ResetPasswordSchema>

export const RefreshSchema = z.object({
  refreshToken: z.string().min(20).max(512),
})
export type RefreshInput = z.infer<typeof RefreshSchema>
