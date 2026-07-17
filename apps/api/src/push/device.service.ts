import { and, eq, ne } from 'drizzle-orm'
import type { Db } from '../db/client'
import { pushDevices } from '../db/schema'

export type PushClient = 'STORE_WEB' | 'DRIVER_WEB'

export class PushDeviceError extends Error {
  constructor(message: string, public status: 400 | 403 | 404 = 400) {
    super(message)
  }
}

function validate(input: { installationId: string; client: PushClient; token: string }, role: string) {
  if (!/^[A-Z0-9._:-]{8,160}$/i.test(input.installationId)) throw new PushDeviceError('Instalação inválida')
  if (input.token.trim().length < 20 || input.token.length > 4096) throw new PushDeviceError('Token inválido')
  if (input.client === 'STORE_WEB' && role !== 'STORE') throw new PushDeviceError('Cliente não permitido para este perfil', 403)
  if (input.client === 'DRIVER_WEB' && role !== 'DRIVER') throw new PushDeviceError('Cliente não permitido para este perfil', 403)
}

export async function registerPushDevice(
  db: Db,
  userId: string,
  role: string,
  input: { installationId: string; client: PushClient; token: string },
) {
  validate(input, role)
  const now = new Date()
  return db.transaction(async (tx) => {
    await tx.update(pushDevices).set({
      enabled: false,
      disabledAt: now,
      updatedAt: now,
      lastFailureClass: 'TOKEN_REPLACED',
    }).where(and(eq(pushDevices.token, input.token), eq(pushDevices.userId, userId)))
    await tx.update(pushDevices).set({
      enabled: false,
      disabledAt: now,
      updatedAt: now,
      lastFailureClass: 'TOKEN_REASSIGNED',
    }).where(and(eq(pushDevices.token, input.token), ne(pushDevices.userId, userId)))
    const [device] = await tx.insert(pushDevices).values({
      userId,
      client: input.client,
      installationId: input.installationId,
      token: input.token,
      enabled: true,
      lastSeenAt: now,
      disabledAt: null,
      failureCount: 0,
      lastFailureClass: null,
      updatedAt: now,
    }).onConflictDoUpdate({
      target: [pushDevices.userId, pushDevices.installationId],
      set: {
        client: input.client,
        token: input.token,
        enabled: true,
        lastSeenAt: now,
        disabledAt: null,
        failureCount: 0,
        lastFailureClass: null,
        updatedAt: now,
      },
    }).returning({ id: pushDevices.id })
    return { id: device!.id }
  })
}

export async function unregisterPushDevice(db: Db, userId: string, installationId: string) {
  if (!/^[A-Z0-9._:-]{8,160}$/i.test(installationId)) throw new PushDeviceError('Instalação inválida')
  await db.update(pushDevices).set({ enabled: false, disabledAt: new Date(), updatedAt: new Date() })
    .where(and(eq(pushDevices.userId, userId), eq(pushDevices.installationId, installationId)))
  return { ok: true as const }
}

export async function disablePushDevice(db: Db, deviceId: string, failureClass: string) {
  await db.update(pushDevices).set({ enabled: false, disabledAt: new Date(), lastFailureClass: failureClass, updatedAt: new Date() })
    .where(eq(pushDevices.id, deviceId))
}
