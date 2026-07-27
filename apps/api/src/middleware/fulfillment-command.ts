import { createMiddleware } from 'hono/factory'
import { HTTPException } from 'hono/http-exception'
import type { Db } from '../db/client'
import type { AppContext } from '../env'
import { requireIdempotencyKey } from '../security/idempotency-key'
import {
  claimFulfillmentCommand,
  completeFulfillmentCommand,
  FulfillmentCommandError,
  hashFulfillmentCommandInput,
} from '../services/fulfillment-command.service'
import { runFulfillmentTransaction } from '../services/fulfillment-transaction.service'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type CommandMatcher = (path: string, method: string) => boolean

class RollbackHttpResponse extends Error {
  constructor(readonly response: Response) {
    super('rollback non-successful fulfillment HTTP command')
  }
}

function commandType(method: string, path: string): string {
  const stable = path.split('/')
    .filter(Boolean)
    .map((segment) => UUID_SEGMENT.test(segment) ? ':id' : segment)
    .slice(0, 5)
    .join(':')
  return `${method}:${stable}`.slice(0, 64)
}

async function normalizedIntent(request: Request): Promise<unknown> {
  const url = new URL(request.url)
  const query = [...url.searchParams.entries()]
    .sort(([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv))
  const contentType = request.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase()
    ?? null
  let body: unknown = null
  if (request.body !== null) {
    const text = await request.clone().text()
    if (contentType === 'application/json') {
      try {
        body = JSON.parse(text) as unknown
      } catch {
        body = text
      }
    } else {
      body = text
    }
  }
  return {
    method: request.method,
    path: url.pathname,
    query,
    contentType,
    body,
  }
}

function replayResponse(replay: {
  httpStatus: number
  resultBody: string
  resultContentType: string | null
}): Response {
  const headers = new Headers()
  if (replay.resultContentType) headers.set('Content-Type', replay.resultContentType)
  headers.set('Idempotency-Replayed', 'true')
  return new Response(replay.resultBody, {
    status: replay.httpStatus,
    headers,
  })
}

/**
 * Wraps an authenticated functional command in one outer transaction. Route services may
 * create nested savepoints, but their writes and the exact successful HTTP receipt commit
 * together. Upload routes are deliberately excluded and use a resumable storage saga.
 */
export function fulfillmentCommandMiddleware(matcher: CommandMatcher = () => true) {
  return createMiddleware<AppContext>(async (c, next) => {
    const method = c.req.method.toUpperCase()
    if (SAFE_METHODS.has(method) || !matcher(c.req.path, method)) {
      await next()
      return
    }
    const principal = c.get('auth')
    if (!principal) throw new HTTPException(401, { message: 'Não autenticado' })
    const idempotencyKey = requireIdempotencyKey(c.req.raw.headers)
    const resourceId = c.req.path
    if (resourceId.length > 200) throw new HTTPException(400, { message: 'Recurso inválido' })
    const inputHash = await hashFulfillmentCommandInput(await normalizedIntent(c.req.raw))
    const originalDb = c.get('db')

    try {
      const response = await runFulfillmentTransaction(originalDb, async (tx) => {
        const claim = await claimFulfillmentCommand(tx, {
          actor: {
            kind: 'USER',
            role: principal.role,
            userId: principal.sub,
          },
          commandType: commandType(method, c.req.path),
          resourceId,
          idempotencyKey,
          inputHash,
        })
        if (claim.kind === 'REPLAY') return replayResponse(claim)

        // Drizzle transactions expose the same query surface plus nested savepoints.
        c.set('db', tx as unknown as Db)
        try {
          await next()
          if (c.res.status < 200 || c.res.status > 299) {
            throw new RollbackHttpResponse(c.res)
          }
          const body = await c.res.clone().text()
          const contentType = c.res.headers.get('Content-Type')
          await completeFulfillmentCommand(tx, claim.receiptId, {
            resultCode: `HTTP_${c.res.status}`,
            resultResourceId: null,
            httpStatus: c.res.status,
            resultBody: body,
            resultContentType: contentType,
          })
          return c.res
        } finally {
          c.set('db', originalDb)
        }
      })
      c.res = response
    } catch (error) {
      c.set('db', originalDb)
      if (error instanceof RollbackHttpResponse) {
        c.res = error.response
        return
      }
      if (error instanceof FulfillmentCommandError) {
        throw new HTTPException(error.status, {
          res: Response.json({ error: error.message, code: error.code }, { status: error.status }),
        })
      }
      throw error
    }
  })
}
