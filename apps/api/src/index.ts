import { and, eq, lte, or } from 'drizzle-orm'
import { app } from './app'
import { createDb } from './db/client'
export { WebBrowserApi, DriverBrowserApi } from './browser-entrypoints'
import { emailOutbox } from './db/schema'
import type { Env } from './env'
import { resolveEmailConfig } from './email/config'
import { dispatchDueOutbox } from './email/outbox.service'
import { EmailDeliveryError, createResendSender } from './email/resend-sender'
import { createPaymentProvider } from './payments/mercadopago'
import { createProviderGetBudget } from './payments/provider-budget'
import { cleanupIdentityState } from './services/identity-cleanup.service'
import { cleanupSessionState } from './services/session-cleanup.service'
import { cancelDueStoreAcceptanceOrders } from './services/order-status.service'
import { runPaymentReconciliation } from './payments/reconciliation.service'
import { autoApproveStaleShiftDailies } from './services/shift.service'
import { deleteExpiredRateLimitBuckets } from './security/rate-limit-cleanup'
import { resolvePayerEmail } from './lib/payer-email'
import { dispatchDuePushOutbox } from './push/outbox.service'
import { expireDueAmendments } from './services/amendment.service'
import { closeExpiredOffers } from './services/offer.service'
import { runReturnEvidenceCleanup } from './services/return-evidence-cleanup.service'
import { runIncidentDeadlines } from './services/incident-deadline.service'
import { runIncidentRetention } from './services/incident-retention.service'
import { purgeExpiredCommunicationContent } from './services/order-communication-retention.service'
import { orphanSummaryHasActivity, reconcileUploadOrphans } from './uploads/orphan-reconciliation.service'
import { resolveReturnEvidenceRetentionDays } from './services/return-evidence-config'

function emailFailureClass(error: unknown): string {
  if (error instanceof EmailDeliveryError) return error.failureClass
  if (error instanceof Error && error.message.startsWith('Email configuration error:')) return 'CONFIG'
  return 'UNEXPECTED'
}

export function shouldEagerlyRefreshPendingPix(env: Env): boolean {
  return env.APP_ENV === 'local'
    && env.MP_LIVE_MODE === 'false'
    && env.MP_TEST_PIX_SCENARIO?.trim() === 'APRO'
}

async function hasDueEmail(db: ReturnType<typeof createDb>['db'], now: Date): Promise<boolean> {
  const [due] = await db.select({ id: emailOutbox.id }).from(emailOutbox).where(or(
    and(eq(emailOutbox.status, 'PENDING'), lte(emailOutbox.nextAttemptAt, now)),
    and(eq(emailOutbox.status, 'PROCESSING'), lte(emailOutbox.leasedUntil, now)),
  )).limit(1)
  return Boolean(due)
}

export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledEvent, env: Env) {
    const { db, client } = createDb(env)
    try {
      const now = new Date()
      try {
        if (await hasDueEmail(db, now)) {
          const emailConfig = resolveEmailConfig(env)
          const dispatch = await dispatchDueOutbox(db, createResendSender(emailConfig), env, now, 50)
          if (dispatch.claimed > 0) console.log('cron: email outbox processado', dispatch)
        }
      } catch (error) {
        console.error('cron: falha no email outbox', { failureClass: emailFailureClass(error) })
      }

      try {
        const identity = await cleanupIdentityState(db, now, 500)
        if (Object.values(identity).some((count) => count > 0)) {
          console.log('cron: identidade limpa', identity)
        }
      } catch {
        console.error('cron: falha na limpeza de identidade', { failureClass: 'UNEXPECTED' })
      }

      try {
        // SEC-SESSIONS-01: bounded session lifecycle cleanup. Isolated — a failure here
        // must not block later cron stages. Logs aggregate counts only.
        const sessions = await cleanupSessionState(db, now, 500)
        if (Object.values(sessions).some((count) => count > 0)) {
          console.log('cron: sessões limpas', sessions)
        }
      } catch {
        console.error('cron: falha na limpeza de sessões', { failureClass: 'UNEXPECTED' })
      }

      const scheduledNow = Number.isFinite(event.scheduledTime) ? new Date(event.scheduledTime) : new Date()
      const acceptance = await cancelDueStoreAcceptanceOrders(db, scheduledNow)
      if (acceptance.cancelled > 0 || acceptance.failed > 0) console.log('cron: aceite de pedidos processado', acceptance)
      const amendments = await expireDueAmendments(db, scheduledNow)
      if (amendments.expired > 0 || amendments.failed > 0) console.log('cron: alterações expiradas', amendments)
      try {
        // OPS-EXCEPTIONS-01: bounded incident deadline stage. Each due row is handled
        // independently; a failure here must not block later cron stages.
        const incidents = await runIncidentDeadlines(db, scheduledNow)
        if (incidents.due > 0 || incidents.proposalTimeouts > 0) console.log('cron: prazos de incidentes processados', incidents)
      } catch {
        console.error('cron: falha nos prazos de incidentes', { failureClass: 'UNEXPECTED' })
      }
      const offers = await closeExpiredOffers(db)
      if (offers > 0) console.log(`cron: vagas expiradas encerradas: ${offers}`)
      try {
        // Fail closed on the same retention configuration used by uploads and
        // return confirmation. Existing deadlines remain in PostgreSQL, but a
        // malformed deployment must not silently run this lifecycle stage.
        resolveReturnEvidenceRetentionDays(env.RETURN_EVIDENCE_RETENTION_DAYS)
        const evidence = await runReturnEvidenceCleanup(db, env.EVIDENCE_BUCKET, now)
        if (Object.values(evidence).some((count) => count > 0)) {
          console.log('cron: evidência privada limpa', evidence)
        }
      } catch {
        console.error('cron: falha na limpeza de evidência privada', { failureClass: 'UNEXPECTED' })
      }
      try {
        // FLOW-COMMS-01: purge expired conversation content + internal notes. Isolated —
        // its failure must not block push, payment, or other cron stages. Logs sanitized counts.
        const comms = await purgeExpiredCommunicationContent(db, now)
        if (comms.conversationsPurged > 0) console.log('cron: conteúdo de conversas expirado removido', comms)
      } catch {
        console.error('cron: falha na retenção de conversas', { failureClass: 'UNEXPECTED' })
      }
      try {
        const retention = await runIncidentRetention(db, env.EVIDENCE_BUCKET, now)
        if (retention.evidenceClaimed > 0 || retention.locationsPurged > 0 || retention.auditsPurged > 0) {
          console.log('cron: retenção de incidentes processada', retention)
        }
      } catch {
        console.error('cron: falha na retenção de incidentes', { failureClass: 'UNEXPECTED' })
      }
      try {
        // SEC-UPLOAD-01: reconcilia órfãos R2 dos três prefixos v1 (uma página por escopo).
        // Estágio isolado — sua falha não impede push/pagamento/demais estágios.
        const orphans = await reconcileUploadOrphans({
          db, publicBucket: env.BUCKET, evidenceBucket: env.EVIDENCE_BUCKET, now,
        })
        if (orphanSummaryHasActivity(orphans)) console.log('cron: órfãos de upload reconciliados', orphans)
      } catch {
        console.error('cron: falha na reconciliação de órfãos', { failureClass: 'UNEXPECTED' })
      }
      const push = await dispatchDuePushOutbox(db, env, {
        limit: 10,
        externalRequestBudget: 11,
        concurrency: 3,
        now,
      })
      if (push.claimed > 0) console.log('cron: push outbox processado', push)
      const provider = createPaymentProvider(env)
      if (provider) {
        const reconciliation = await runPaymentReconciliation(db, provider, now, {
          resolvePayerEmail: (email, userId) => resolvePayerEmail(env, email, userId),
          providerBudget: createProviderGetBudget(db, env.RATE_LIMIT_HMAC_SECRET),
        }, { eagerPendingPix: shouldEagerlyRefreshPendingPix(env) })
        if (Object.values(reconciliation).some((count) => count > 0)) console.log('cron: pagamentos reconciliados', reconciliation)
      }
      const recoveredPush = await dispatchDuePushOutbox(db, env, {
        limit: 10,
        externalRequestBudget: 11,
        concurrency: 3,
        now: new Date(),
      })
      if (recoveredPush.claimed > 0) console.log('cron: push outbox recuperado', recoveredPush)
      const dailies = await autoApproveStaleShiftDailies(db)
      if (dailies > 0) console.log(`cron: ${dailies} diárias de turno aprovadas automaticamente`)
      const dailyPush = await dispatchDuePushOutbox(db, env, {
        limit: 10, externalRequestBudget: 11, concurrency: 3, now: new Date(),
      })
      if (dailyPush.claimed > 0) console.log('cron: push de diárias processado', dailyPush)
      const buckets = await deleteExpiredRateLimitBuckets(db)
      if (buckets > 0) console.log(`cron: ${buckets} rate limit buckets expirados removidos`)
    } finally {
      await client.end()
    }
  },
}
