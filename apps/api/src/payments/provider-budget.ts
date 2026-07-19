import { PostgresRateLimiter } from '../security/rate-limit'
import { POLICIES } from '../security/rate-limit-policies'
import type { Db } from '../db/client'

/**
 * Global, environment-wide budget for authoritative Mercado Pago Order lookups.
 * Backed by the shared PostgreSQL rate limiter so background and cron callers draw
 * from one bucket regardless of Worker isolate or client IP.
 */
export type ProviderBudgetDecision = { allowed: boolean; retryAfterSeconds: number }

export type ProviderBudget = {
  /** Charge one authoritative-refresh unit. Never throws for a denied budget. */
  consume: (now: Date) => Promise<ProviderBudgetDecision>
}

/** Opaque constant subject: the budget bounds cost globally, not per address. */
export const PROVIDER_BUDGET_SUBJECT = 'mercado-pago-orders'

export function createProviderGetBudget(db: Db, secret: string): ProviderBudget {
  const limiter = new PostgresRateLimiter(db, secret)
  return {
    async consume(now: Date): Promise<ProviderBudgetDecision> {
      const decision = await limiter.consume(POLICIES.paymentWebhookProviderGetGlobalMinute, PROVIDER_BUDGET_SUBJECT, now)
      return { allowed: decision.allowed, retryAfterSeconds: Math.max(1, decision.retryAfterSeconds) }
    },
  }
}
