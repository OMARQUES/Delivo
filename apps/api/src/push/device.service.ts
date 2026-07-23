import { and, eq, inArray, or, sql } from 'drizzle-orm'
import type { PushClient } from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import { pushDevices, pushOutbox } from '../db/schema'
import { browserClientForRole, type BrowserClientKind, type SessionRole } from '../security/session-policy'

export type RegisterPushDeviceInput = {
  installationId: string
  client: PushClient
  fid: string
}

const INSTALLATION_ID = /^[A-Z0-9._:-]{8,160}$/i
const FID = /^[A-Z0-9_-]{8,256}$/i
const NON_TERMINAL_DELIVERIES = ['PENDING', 'PROCESSING'] as const
const CLIENT_ROLE: Record<PushClient, 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'> = {
  CUSTOMER_WEB: 'CUSTOMER',
  STORE_WEB: 'STORE',
  DRIVER_WEB: 'DRIVER',
  ADMIN_WEB: 'ADMIN',
}
// Which browser session kind each push client may bind to.
const PUSH_CLIENT_SESSION_KIND: Record<PushClient, BrowserClientKind> = {
  CUSTOMER_WEB: 'WEB',
  STORE_WEB: 'WEB',
  ADMIN_WEB: 'WEB',
  DRIVER_WEB: 'DRIVER_WEB',
}

export class PushDeviceError extends Error {
  constructor(message: string, public status: 400 | 403 | 404 = 400) {
    super(message)
  }
}

function validate(input: RegisterPushDeviceInput, role: string): RegisterPushDeviceInput {
  const installationId = input.installationId.trim()
  const fid = input.fid.trim()
  if (!INSTALLATION_ID.test(installationId)) throw new PushDeviceError('Instalação inválida')
  if (!FID.test(fid)) throw new PushDeviceError('FID inválido')
  if (CLIENT_ROLE[input.client] !== role) throw new PushDeviceError('Cliente não permitido para este perfil', 403)
  return { installationId, fid, client: input.client }
}

export async function disablePushDeviceTarget(
  tx: DbTransaction,
  deviceId: string,
  failureClass: string,
  now = new Date(),
) {
  await tx.update(pushDevices).set({
    enabled: false,
    targetId: null,
    disabledAt: now,
    lastFailureClass: failureClass,
    updatedAt: now,
  }).where(eq(pushDevices.id, deviceId))
  await tx.update(pushOutbox).set({
    status: 'DISABLED',
    leasedUntil: null,
    failureClass,
    updatedAt: now,
  }).where(and(
    eq(pushOutbox.deviceId, deviceId),
    inArray(pushOutbox.status, [...NON_TERMINAL_DELIVERIES]),
  ))
}

export async function disablePushDevicesForPrincipal(
  tx: DbTransaction,
  userId: string,
  client: PushClient,
  failureClass: string,
  now = new Date(),
) {
  const devices = await tx.select({ id: pushDevices.id }).from(pushDevices)
    .where(and(eq(pushDevices.userId, userId), eq(pushDevices.client, client)))
    .for('update')
  for (const device of devices) await disablePushDeviceTarget(tx, device.id, failureClass, now)
}

/** Disable every enabled device bound to any of the given sessions. */
export async function disablePushDevicesForSessions(
  tx: DbTransaction,
  sessionIds: string[],
  failureClass: string,
  now = new Date(),
) {
  if (sessionIds.length === 0) return
  const devices = await tx.select({ id: pushDevices.id }).from(pushDevices)
    .where(and(inArray(pushDevices.sessionId, sessionIds), eq(pushDevices.enabled, true)))
    .for('update')
  for (const device of devices) await disablePushDeviceTarget(tx, device.id, failureClass, now)
}

export async function registerPushDevice(
  db: Db,
  userId: string,
  role: string,
  sessionId: string,
  clientKind: BrowserClientKind,
  rawInput: RegisterPushDeviceInput,
) {
  const input = validate(rawInput, role)
  // SEC-SESSIONS-01: role, session client kind and push client must all agree, so a
  // device can never bind to a session of the wrong kind.
  if (browserClientForRole(role as SessionRole) !== clientKind) {
    throw new PushDeviceError('Sessão incompatível com o perfil', 403)
  }
  if (PUSH_CLIENT_SESSION_KIND[input.client] !== clientKind) {
    throw new PushDeviceError('Cliente push incompatível com a sessão', 403)
  }
  const now = new Date()
  return db.transaction(async (tx) => {
    const installationLabel = `push-installation:${userId}:${input.installationId}`
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${installationLabel}, 0))`)
    const [knownInstallation] = await tx.select({ targetId: pushDevices.targetId }).from(pushDevices).where(and(
      eq(pushDevices.userId, userId),
      eq(pushDevices.installationId, input.installationId),
    )).limit(1)
    const targetLabels = [...new Set([
      input.fid,
      ...(knownInstallation?.targetId ? [knownInstallation.targetId] : []),
    ])].sort().map((fid) => `push-fid:${fid}`)
    for (const label of targetLabels) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${label}, 0))`)
    }

    const matching = await tx.select().from(pushDevices).where(or(
      eq(pushDevices.targetId, input.fid),
      and(eq(pushDevices.userId, userId), eq(pushDevices.installationId, input.installationId)),
    )).for('update')
    const current = matching.find((device) => device.userId === userId && device.installationId === input.installationId)
    for (const device of matching) {
      if (device.id !== current?.id && device.targetId === input.fid) {
        await disablePushDeviceTarget(tx, device.id, 'TARGET_REASSIGNED', now)
      }
    }

    const [device] = await tx.insert(pushDevices).values({
      userId,
      sessionId,
      client: input.client,
      installationId: input.installationId,
      targetKind: 'FCM_FID',
      targetId: input.fid,
      enabled: true,
      lastSeenAt: now,
      disabledAt: null,
      failureCount: 0,
      lastFailureClass: null,
      updatedAt: now,
    }).onConflictDoUpdate({
      target: [pushDevices.userId, pushDevices.installationId],
      set: {
        // Re-registration moves the same installation to the current session.
        sessionId,
        client: input.client,
        targetKind: 'FCM_FID',
        targetId: input.fid,
        enabled: true,
        lastSeenAt: now,
        disabledAt: null,
        failureCount: 0,
        lastFailureClass: null,
        updatedAt: now,
      },
    }).returning({ id: pushDevices.id })
    if (!device) throw new PushDeviceError('Dispositivo não registrado')
    return { id: device.id }
  })
}

export async function unregisterPushDevice(
  db: Db,
  userId: string,
  rawInstallationId: string,
  failureClass = 'DEVICE_REVOKED',
) {
  const installationId = rawInstallationId.trim()
  if (!INSTALLATION_ID.test(installationId)) throw new PushDeviceError('Instalação inválida')
  await db.transaction(async (tx) => {
    const devices = await tx.select({ id: pushDevices.id }).from(pushDevices).where(and(
      eq(pushDevices.userId, userId),
      eq(pushDevices.installationId, installationId),
    )).for('update')
    for (const device of devices) await disablePushDeviceTarget(tx, device.id, failureClass)
  })
  return { ok: true as const }
}

export async function disablePushDevice(db: Db, deviceId: string, failureClass: string) {
  await db.transaction((tx) => disablePushDeviceTarget(tx, deviceId, failureClass))
}
