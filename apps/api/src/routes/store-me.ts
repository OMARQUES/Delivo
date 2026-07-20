import { createRoute, z } from '@hono/zod-openapi'
import { HTTPException } from 'hono/http-exception'
import { StoreUpdateSchema } from '@delivery/shared/schemas'
import { createRouter } from '../app-factory'
import { authMiddleware, requireRole } from '../middleware/auth'
import { getStoreByOwner, updateStore, StoreError } from '../services/store.service'
import { setStorePickupConfirmationMode, HandoffSettingsError } from '../services/handoff-settings.service'
import { consumeAll } from '../security/auth-abuse'
import { resolveClientIp } from '../security/client-ip'
import { POLICIES } from '../security/rate-limit-policies'
import { readLimitedArrayBuffer } from '../security/request-body'
import { UPLOAD_POLICIES, createUploadObjectKey, resolveUploadQuotaConfig } from '../uploads/config'
import { UploadError, createCloudflareImageProcessor, normalizeUserImage } from '../uploads/image-normalizer'
import { attachStoreLogoUpload, deleteNewObjectIfDefinitelyUnreferenced } from '../uploads/upload-storage.service'

export const storeMeRoutes = createRouter()

storeMeRoutes.use('/store/*', authMiddleware, requireRole('STORE'))

function rethrow(e: unknown): never {
  if (e instanceof StoreError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof HandoffSettingsError) throw new HTTPException(e.status, { message: e.message })
  throw e
}

const StoreOut = z.object({ id: z.string(), slug: z.string(), name: z.string() }).passthrough()

storeMeRoutes.openapi(
  createRoute({
    method: 'get', path: '/store/me',
    responses: { 200: { description: 'Minha loja', content: { 'application/json': { schema: StoreOut } } } },
  }),
  async (c) => {
    const store = await getStoreByOwner(c.get('db'), c.get('auth')!.sub)
    if (!store) throw new HTTPException(404, { message: 'Loja não encontrada' })
    return c.json(store, 200)
  },
)

storeMeRoutes.openapi(
  createRoute({
    method: 'patch', path: '/store/me',
    request: { body: { content: { 'application/json': { schema: StoreUpdateSchema } } } },
    responses: { 200: { description: 'Atualizada', content: { 'application/json': { schema: StoreOut } } } },
  }),
  async (c) => {
    const store = await getStoreByOwner(c.get('db'), c.get('auth')!.sub)
    if (!store) throw new HTTPException(404, { message: 'Loja não encontrada' })
    const { pickupConfirmationMode, ...rest } = c.req.valid('json')
    if (pickupConfirmationMode === undefined && Object.keys(rest).length === 0) {
      throw new HTTPException(400, { message: 'Nada para atualizar' })
    }
    // Pickup preference is audited via the dedicated store-setting command, never a raw update.
    if (pickupConfirmationMode !== undefined) {
      await setStorePickupConfirmationMode(c.get('db'), {
        storeId: store.id,
        mode: pickupConfirmationMode,
        actorUserId: c.get('auth')!.sub,
        requestId: c.get('requestId'),
      }).catch(rethrow)
    }
    if (Object.keys(rest).length > 0) {
      await updateStore(c.get('db'), store.id, rest).catch(rethrow)
    }
    const updated = await getStoreByOwner(c.get('db'), c.get('auth')!.sub)
    return c.json(updated!, 200)
  },
)

const DECLARED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const MAX_LOGO_BYTES = UPLOAD_POLICIES.STORE_LOGO.rawMaxBytes

/** Mapeia erros sanitizados do boundary para HTTP; nunca vaza detalhe do provedor. */
function rethrowUpload(e: unknown): never {
  if (e instanceof UploadError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof StoreError) throw new HTTPException(e.status, { message: e.message })
  throw e
}

storeMeRoutes.put('/store/me/logo', async (c) => {
  // Ownership antes de qualquer processamento/armazenamento.
  const store = await getStoreByOwner(c.get('db'), c.get('auth')!.sub)
  if (!store) throw new HTTPException(404, { message: 'Loja não encontrada' })
  // Pré-checagem barata do tipo declarado (o normalizador revalida de forma autoritativa).
  const declaredType = (c.req.header('Content-Type') ?? '').split(';', 1)[0]!.trim().toLowerCase()
  if (!DECLARED_IMAGE_TYPES.includes(declaredType)) throw new HTTPException(400, { message: 'Envie uma imagem JPEG, PNG ou WebP válida' })
  // Quota resolvida (fail closed) antes de Images/R2.
  const quota = resolveUploadQuotaConfig(c.env)
  await consumeAll(c, [POLICIES.logoUploadPrincipalHour, POLICIES.logoUploadPrincipalDay], c.get('auth')!.sub)
  await consumeAll(c, [POLICIES.logoUploadIpHour], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
  const body = await readLimitedArrayBuffer(c.req.raw, MAX_LOGO_BYTES, 'A imagem excede os limites permitidos', 413)

  const processor = createCloudflareImageProcessor(c.env.IMAGES)
  const normalized = await normalizeUserImage({
    processor, kind: 'STORE_LOGO', declaredContentType: declaredType, rawBytes: body,
  }).catch(rethrowUpload)

  const key = createUploadObjectKey('STORE_LOGO')
  try {
    await c.env.BUCKET.put(key, normalized.bytes, { httpMetadata: { contentType: normalized.contentType } })
  } catch {
    throw new HTTPException(503, { message: 'Não foi possível salvar a imagem; tente novamente' })
  }

  let attachment
  try {
    attachment = await attachStoreLogoUpload(c.get('db'), {
      storeId: store.id, key, sizeBytes: normalized.sizeBytes, quotaBytes: quota.publicMediaBytes,
    })
  } catch (e) {
    // Compensa apenas se a chave nova for definitivamente não referenciada.
    await deleteNewObjectIfDefinitelyUnreferenced({ db: c.get('db'), bucket: c.env.BUCKET, kind: 'STORE_LOGO', key })
    if (e instanceof UploadError || e instanceof StoreError) rethrowUpload(e)
    console.error('store logo attach failed', { storeId: store.id, errorClass: e instanceof Error ? e.name : typeof e })
    throw new HTTPException(500, { message: 'Erro interno' })
  }

  // Troca bem-sucedida: apaga o objeto anterior best-effort (o scanner é o fallback durável).
  if (attachment.replacedKey) {
    await c.env.BUCKET.delete(attachment.replacedKey).catch(() =>
      console.error('replaced logo delete failed', { storeId: store.id }))
  }
  return c.json({ logoKey: key }, 200)
})
