import { Hono } from 'hono'
import type { AppContext } from '../env'

/** Serve objetos do R2 (logos, fotos). Rota pública, cache forte (chaves imutáveis). */
export const mediaRoutes = new Hono<AppContext>()
// SEC-UPLOAD-01: só chaves canônicas `v1` WebP com UUID minúsculo são servíveis.
// SEC-MEDIA-01: `returns/*` (evidência privada) nunca é público — negado por não casar.
const PUBLIC_MEDIA_KEY =
  /^(logos|products)\/v1\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/

mediaRoutes.get('/media/:key{.+}', async (c) => {
  const key = c.req.param('key')
  if (!PUBLIC_MEDIA_KEY.test(key)) return c.json({ error: 'Not Found' }, 404)
  const obj = await c.env.BUCKET.get(key)
  if (!obj) return c.json({ error: 'Not Found' }, 404)
  return new Response(obj.body, {
    headers: {
      'Content-Type': 'image/webp',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  })
})
