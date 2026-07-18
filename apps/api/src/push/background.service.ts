import { createDb } from '../db/client'
import type { Env } from '../env'
import { dispatchDuePushOutbox } from './outbox.service'

export async function processPushOutboxInBackground(
  env: Env,
  ids?: readonly string[],
  now = new Date(),
): Promise<void> {
  const uniqueIds = ids ? [...new Set(ids)].slice(0, 10) : undefined
  if (uniqueIds?.length === 0) return
  const { db, client } = createDb(env)
  try {
    await dispatchDuePushOutbox(db, env, {
      ids: uniqueIds,
      limit: 10,
      externalRequestBudget: 11,
      concurrency: 3,
      now,
    })
  } finally {
    await client.end({ timeout: 5 })
  }
}
