import type { Context } from 'hono'
import type { AppContext } from '../env'
import { processPushOutboxInBackground } from './background.service'

export function scheduleDuePush(c: Context<AppContext>, now = new Date()): void {
  try {
    c.executionCtx.waitUntil(
      processPushOutboxInBackground(c.env, undefined, now).catch(() => undefined),
    )
  } catch {
    // Cron remains the durable fallback outside a Worker ExecutionContext.
  }
}
