import { HTTPException } from 'hono/http-exception'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Mutating HTTP commands use one explicit, bounded replay identity. */
export function requireIdempotencyKey(headers: Headers): string {
  const value = headers.get('Idempotency-Key')?.trim()
  if (!value || !UUID.test(value)) {
    throw new HTTPException(400, { message: 'Idempotency-Key UUID obrigatório' })
  }
  return value.toLowerCase()
}
