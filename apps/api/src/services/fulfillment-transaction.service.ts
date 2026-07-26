import type { Db, DbTransaction } from '../db/client'

const RETRYABLE_POSTGRES_CODES = new Set(['40001', '40P01'])
const MAX_TRANSACTION_ATTEMPTS = 3

function postgresCode(error: unknown): string | null {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; cause?: unknown }
    if (typeof candidate.code === 'string') return candidate.code
    current = candidate.cause
  }
  return null
}

function retryBackoff(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5 * attempt))
}

/**
 * Runs one fulfillment command with a small retry budget for PostgreSQL concurrency aborts only.
 * The callback must derive every external effect through transactional outbox rows; it may run
 * more than once before one attempt commits.
 */
export async function runFulfillmentTransaction<T>(
  db: Db,
  work: (tx: DbTransaction) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; attempt <= MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
    try {
      return await db.transaction(work)
    } catch (error) {
      const code = postgresCode(error)
      if (!code || !RETRYABLE_POSTGRES_CODES.has(code) || attempt === MAX_TRANSACTION_ATTEMPTS) {
        throw error
      }
      await retryBackoff(attempt)
    }
  }
  throw new Error('unreachable fulfillment transaction retry state')
}
