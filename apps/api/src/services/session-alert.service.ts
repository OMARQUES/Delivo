import { eq } from 'drizzle-orm'
import type { PushClient } from '@delivery/shared'
import type { Db } from '../db/client'
import { users } from '../db/schema'
import { enqueueNoticeEmail } from '../email/outbox.service'
import { enqueuePushEvent } from '../push/enqueue.service'

const ROLE_PUSH_CLIENT: Record<string, PushClient> = {
  CUSTOMER: 'CUSTOMER_WEB',
  STORE: 'STORE_WEB',
  DRIVER: 'DRIVER_WEB',
  ADMIN: 'ADMIN_WEB',
}

/**
 * SEC-SESSIONS-01 generic security alert, sent AFTER the security mutation has committed.
 * Enqueues one `ACCOUNT_SECURITY_ALERT` Push to the user's REMAINING enabled devices
 * (affected devices were already disabled by revocation) plus a deduplicated
 * `SECURITY_ALERT_NOTICE` email. Keyed by the durable security-event UUID. Never throws:
 * alert delivery must never roll back the mutation or falsely claim delivery. Carries no
 * device, IP, location, raw reason or provider detail.
 */
export async function enqueueSecurityAlert(
  db: Db,
  params: { userId: string; securityEventId: string },
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const [user] = await tx
        .select({ role: users.role, email: users.email })
        .from(users)
        .where(eq(users.id, params.userId))
        .limit(1)
      if (!user) return
      const client = ROLE_PUSH_CLIENT[user.role]
      if (client) {
        await enqueuePushEvent(tx, {
          kind: 'ACCOUNT_SECURITY_ALERT',
          occurrenceId: params.securityEventId,
          recipients: [{ userId: params.userId, client }],
          referenceKind: 'SECURITY_EVENT',
          referenceId: params.securityEventId,
          reasonCode: 'ACCOUNT_SECURITY_ALERT',
        })
      }
      await enqueueNoticeEmail(tx, {
        template: 'SECURITY_ALERT_NOTICE',
        recipient: user.email,
        dedupeSubjectKey: params.securityEventId,
      })
    })
  } catch {
    // Best-effort: a Push/email failure never affects the already-committed mutation.
  }
}
