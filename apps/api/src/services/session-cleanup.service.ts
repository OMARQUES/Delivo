import { sql } from 'drizzle-orm'
import type { Db } from '../db/client'

const MAX_CLEANUP_BATCH = 500
const DAY_MS = 24 * 60 * 60_000

export type SessionCleanupSummary = {
  stepUpGrants: number
  refreshTokens: number
  sessions: number
}

function boundedLimit(limit: number): number {
  if (!Number.isFinite(limit)) return MAX_CLEANUP_BATCH
  return Math.min(MAX_CLEANUP_BATCH, Math.max(0, Math.floor(limit)))
}

/**
 * SEC-SESSIONS-01 bounded session lifecycle cleanup, deleted in dependency order with
 * owner/age predicates in each delete (never an unguarded read-then-delete loop):
 *  1. step-up grants past their (<=5 minute) expiry;
 *  2. refresh tokens past `absolute + 7 days` (their expires_at equals the parent absolute);
 *  3. closed/expired sessions at least 30 days old AND with no retained refresh child —
 *     so an early-revoked session outlives 30 days while forensic refresh hashes remain.
 */
export async function cleanupSessionState(
  db: Db,
  now = new Date(),
  limit = MAX_CLEANUP_BATCH,
): Promise<SessionCleanupSummary> {
  const batch = boundedLimit(limit)
  const summary: SessionCleanupSummary = { stepUpGrants: 0, refreshTokens: 0, sessions: 0 }
  if (batch === 0) return summary

  const nowParam = now.toISOString()
  const sevenDaysAgo = new Date(now.getTime() - 7 * DAY_MS).toISOString()
  const thirtyDaysAgo = new Date(now.getTime() - 30 * DAY_MS).toISOString()

  const grants = await db.execute<{ id: string }>(sql`
    with doomed as (
      select id from session_step_up_grants
      where expires_at <= ${nowParam}::timestamptz
      order by expires_at asc, id asc
      limit ${batch}
    )
    delete from session_step_up_grants as g using doomed where g.id = doomed.id returning g.id
  `)
  summary.stepUpGrants = grants.length

  const refresh = await db.execute<{ id: string }>(sql`
    with doomed as (
      select id from refresh_tokens
      where expires_at <= ${sevenDaysAgo}::timestamptz
      order by expires_at asc, id asc
      limit ${batch}
    )
    delete from refresh_tokens as r using doomed where r.id = doomed.id returning r.id
  `)
  summary.refreshTokens = refresh.length

  const sessions = await db.execute<{ id: string }>(sql`
    with doomed as (
      select s.id
      from auth_sessions as s
      where (
        (s.revoked_at is not null and s.revoked_at <= ${thirtyDaysAgo}::timestamptz)
        or s.absolute_expires_at <= ${thirtyDaysAgo}::timestamptz
      )
      and not exists (select 1 from refresh_tokens as r where r.family_id = s.id)
      order by s.absolute_expires_at asc, s.id asc
      limit ${batch}
    )
    delete from auth_sessions as s using doomed where s.id = doomed.id returning s.id
  `)
  summary.sessions = sessions.length

  return summary
}
