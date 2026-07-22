/**
 * SEC-UPLOAD-01: anexação transacional e compensação segura dos uploads canônicos.
 *
 * Cada anexação bloqueia primeiro a linha da Store (`FOR UPDATE`) — mesma ordem de lock
 * nas três rotas — agrega o uso corrente, projeta a substituição e só grava chave+tamanho
 * juntos quando cabe na quota. A compensação nunca apaga uma chave que possa ter sido
 * commitada como viva: ela consulta a referência autoritativa e, na dúvida, não apaga.
 */

import { and, eq, sql } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import { incidentEvidence, products, returnEvidence, stores } from '../db/schema'
import { StoreError } from '../services/store.service'
import { CatalogError } from '../services/catalog.service'
import { quotaExceededError } from './image-normalizer'
import type { UploadKind } from './config'

export type PublicUploadAttachment = {
  key: string
  sizeBytes: number
  replacedKey: string | null
}

/** Soma (bigint→number) dos tamanhos de foto de produto ativos da Store. */
async function productPhotoUsageBytes(tx: DbTransaction, storeId: string): Promise<number> {
  const [row] = await tx
    .select({ total: sql<string>`coalesce(sum(${products.photoSizeBytes}), 0)` })
    .from(products)
    .where(eq(products.storeId, storeId))
  return Number(row?.total ?? 0)
}

export async function attachStoreLogoUpload(db: Db, input: {
  storeId: string
  key: string
  sizeBytes: number
  quotaBytes: number
}): Promise<PublicUploadAttachment> {
  return db.transaction(async (tx) => {
    const [store] = await tx
      .select({ logoKey: stores.logoKey, logoSizeBytes: stores.logoSizeBytes })
      .from(stores)
      .where(eq(stores.id, input.storeId))
      .for('update')
    if (!store) throw new StoreError('Loja não encontrada', 404)

    // Substituição do logo: projeção = fotos de produto + novo logo (logo antigo sai).
    const projected = (await productPhotoUsageBytes(tx, input.storeId)) + input.sizeBytes
    if (projected > input.quotaBytes) throw quotaExceededError()

    await tx.update(stores)
      .set({ logoKey: input.key, logoSizeBytes: input.sizeBytes })
      .where(eq(stores.id, input.storeId))
    return { key: input.key, sizeBytes: input.sizeBytes, replacedKey: store.logoKey }
  })
}

export async function attachProductPhotoUpload(db: Db, input: {
  storeId: string
  productId: string
  key: string
  sizeBytes: number
  quotaBytes: number
}): Promise<PublicUploadAttachment> {
  return db.transaction(async (tx) => {
    // Store-first lock serializa uploads concorrentes da mesma Store.
    const [store] = await tx
      .select({ logoSizeBytes: stores.logoSizeBytes })
      .from(stores)
      .where(eq(stores.id, input.storeId))
      .for('update')
    if (!store) throw new StoreError('Loja não encontrada', 404)

    const [product] = await tx
      .select({ photoKey: products.photoKey, photoSizeBytes: products.photoSizeBytes })
      .from(products)
      .where(and(eq(products.id, input.productId), eq(products.storeId, input.storeId)))
      .for('update')
    if (!product) throw new CatalogError('Produto não encontrado', 404)

    const logoSize = store.logoSizeBytes ?? 0
    const oldPhotoSize = product.photoSizeBytes ?? 0
    const otherPhotos = (await productPhotoUsageBytes(tx, input.storeId)) - oldPhotoSize
    const projected = logoSize + otherPhotos + input.sizeBytes
    if (projected > input.quotaBytes) throw quotaExceededError()

    await tx.update(products)
      .set({ photoKey: input.key, photoSizeBytes: input.sizeBytes })
      .where(and(eq(products.id, input.productId), eq(products.storeId, input.storeId)))
    return { key: input.key, sizeBytes: input.sizeBytes, replacedKey: product.photoKey }
  })
}

/** Referência autoritativa de uma chave `v1` viva, por tipo de upload. */
export async function isUploadKeyReferenced(db: Db, kind: UploadKind, key: string): Promise<boolean> {
  if (kind === 'STORE_LOGO') {
    const [row] = await db.select({ one: sql`1` }).from(stores).where(eq(stores.logoKey, key)).limit(1)
    return Boolean(row)
  }
  if (kind === 'PRODUCT_PHOTO') {
    const [row] = await db.select({ one: sql`1` }).from(products).where(eq(products.photoKey, key)).limit(1)
    return Boolean(row)
  }
  if (kind === 'INCIDENT_EVIDENCE') {
    const [row] = await db.select({ one: sql`1` }).from(incidentEvidence).where(eq(incidentEvidence.objectKey, key)).limit(1)
    return Boolean(row)
  }
  const [row] = await db.select({ one: sql`1` }).from(returnEvidence).where(eq(returnEvidence.objectKey, key)).limit(1)
  return Boolean(row)
}

/**
 * Deleta o objeto novo apenas quando a referência retorna definitivamente `false`.
 * Incerteza do banco (consulta falha) é tratada como referenciada: deixa um órfão
 * limitado para o reconciliador, nunca apaga algo que pode ter commitado vivo.
 */
export async function deleteNewObjectIfDefinitelyUnreferenced(input: {
  db: Db
  bucket: R2Bucket
  kind: UploadKind
  key: string
}): Promise<'DELETED' | 'REFERENCED_OR_UNCERTAIN' | 'DELETE_FAILED'> {
  let referenced: boolean
  try {
    referenced = await isUploadKeyReferenced(input.db, input.kind, input.key)
  } catch {
    return 'REFERENCED_OR_UNCERTAIN'
  }
  if (referenced) return 'REFERENCED_OR_UNCERTAIN'
  try {
    await input.bucket.delete(input.key)
    return 'DELETED'
  } catch {
    return 'DELETE_FAILED'
  }
}
