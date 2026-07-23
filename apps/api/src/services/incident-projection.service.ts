import type { orderIncidents } from '../db/schema'

/**
 * OPS-EXCEPTIONS-01: role-scoped incident projections. These are the only shapes exposed to
 * participants. The private narrative (safety/damage) is Driver/ADMIN only; exact coordinates
 * are never in any of these — they live in the audited location detail endpoint.
 */

export type IncidentRow = typeof orderIncidents.$inferSelect

type BaseIncident = {
  id: string
  orderId: string
  type: IncidentRow['type']
  state: IncidentRow['state']
  outcome: IncidentRow['outcome']
  publicReasonCode: string | null
  createdAt: string
  closedAt: string | null
}

function base(incident: IncidentRow): BaseIncident {
  return {
    id: incident.id,
    orderId: incident.orderId,
    type: incident.type,
    state: incident.state,
    outcome: incident.outcome,
    publicReasonCode: incident.publicReasonCode,
    createdAt: incident.createdAt.toISOString(),
    closedAt: incident.closedAt ? incident.closedAt.toISOString() : null,
  }
}

/** Customer sees their claim/resolution progress; never private notes or coordinates. */
export function projectIncidentForCustomer(incident: IncidentRow) {
  return {
    ...base(incident),
    preference: incident.customerPreference,
    correctionAddressId: incident.correctionAddressId,
    selectedResolution: incident.selectedResolution,
    currentDeadlineAt: incident.currentDeadlineAt ? incident.currentDeadlineAt.toISOString() : null,
  }
}

/** Store sees operational state and permitted-command inputs; never the Driver safety note. */
export function projectIncidentForStore(incident: IncidentRow) {
  const permittedCommands: string[] = []
  if (!incident.closedAt && incident.state === 'AWAITING_STORE') {
    if (incident.type === 'GOODS_DAMAGED_IN_TRANSIT') {
      permittedCommands.push('DAMAGE_ACCEPT', 'DAMAGE_CONTEST')
    } else if (['ITEM_MISSING', 'ITEM_WRONG', 'ITEM_DAMAGED'].includes(incident.type)) {
      permittedCommands.push('REFUND_EXACT', 'START_CORRECTION', 'CONTEST')
    }
  }
  if (!incident.closedAt && incident.state === 'IN_CORRECTION') {
    permittedCommands.push('CREATE_CORRECTION_RUN')
    if (incident.type === 'GOODS_DAMAGED_IN_TRANSIT') permittedCommands.push('WAIVE_RETURN')
  }
  if (!incident.closedAt && incident.type === 'DRIVER_CANNOT_CONTINUE') {
    permittedCommands.push('RETARGET_RESCUE')
  }
  return {
    ...base(incident),
    preference: incident.customerPreference,
    selectedResolution: incident.selectedResolution,
    correctionAddressId: incident.correctionAddressId,
    holdsStoreProceeds: incident.holdsStoreProceeds,
    currentDeadlineAt: incident.currentDeadlineAt ? incident.currentDeadlineAt.toISOString() : null,
    permittedCommands,
  }
}

/** Driver sees a private narrative only when they authored that incident. */
export function projectIncidentForDriver(incident: IncidentRow, viewerUserId: string) {
  return {
    ...base(incident),
    privateNote: incident.originUserId === viewerUserId ? incident.privateNote : null,
    currentDeadlineAt: incident.currentDeadlineAt ? incident.currentDeadlineAt.toISOString() : null,
  }
}

/** ADMIN sees the full record including private note and responsibility. */
export function projectIncidentForAdmin(incident: IncidentRow) {
  return {
    ...base(incident),
    storeId: incident.storeId,
    customerId: incident.customerId,
    originRole: incident.originRole,
    preference: incident.customerPreference,
    selectedResolution: incident.selectedResolution,
    responsibility: incident.responsibility,
    holdsStoreProceeds: incident.holdsStoreProceeds,
    privateNote: incident.privateNote,
    currentDeadlineAt: incident.currentDeadlineAt ? incident.currentDeadlineAt.toISOString() : null,
    updatedAt: incident.updatedAt.toISOString(),
  }
}

export type RescuePointViewer = { role: 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'; isAssignedRescuer?: boolean }

/**
 * Exact rescue pickup coordinates are visible during active work only to the involved Driver
 * (once assigned) and ADMIN. Store sees operational state/ETA; Customer never sees the point.
 * Returns null coordinates for everyone else — the caller must not surface them another way.
 */
export function projectRescuePoint(
  point: { lat: number; lng: number } | null,
  viewer: RescuePointViewer,
  active: boolean,
): { lat: number; lng: number } | null {
  if (!point || !active) return null
  if (viewer.role === 'ADMIN') return { lat: point.lat, lng: point.lng }
  if (viewer.role === 'DRIVER' && viewer.isAssignedRescuer) return { lat: point.lat, lng: point.lng }
  return null
}
