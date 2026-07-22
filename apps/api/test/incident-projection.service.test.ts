import { describe, expect, it } from 'vitest'
import {
  projectIncidentForAdmin,
  projectIncidentForCustomer,
  projectIncidentForDriver,
  projectIncidentForStore,
  projectRescuePoint,
  type IncidentRow,
} from '../src/services/incident-projection.service'

const row: IncidentRow = {
  id: 'inc-1',
  orderId: 'order-1',
  storeId: 'store-1',
  customerId: 'cust-1',
  type: 'UNSAFE_DELIVERY',
  state: 'AWAITING_ADMIN',
  originRole: 'DRIVER',
  originUserId: 'driver-1',
  customerPreference: null,
  correctionAddressId: null,
  selectedResolution: null,
  responsibility: 'DRIVER',
  holdsStoreProceeds: true,
  currentDeadlineAt: new Date('2026-07-22T12:30:00.000Z'),
  deadlineLeaseOwner: null,
  deadlineLeasedUntil: null,
  responseWindowMinutes: 10,
  contactWindowMinutes: null,
  publicReasonCode: 'SAFETY_STOP',
  privateNote: 'aggressive dog at the gate',
  outcome: null,
  supportEscalationId: null,
  createdAt: new Date('2026-07-22T12:00:00.000Z'),
  updatedAt: new Date('2026-07-22T12:10:00.000Z'),
  closedAt: null,
}

describe('incident projections — field matrices', () => {
  it('never exposes the private note to Customer or Store', () => {
    const customer = projectIncidentForCustomer(row)
    const store = projectIncidentForStore(row)
    expect(JSON.stringify(customer)).not.toContain('aggressive dog')
    expect(JSON.stringify(store)).not.toContain('aggressive dog')
    expect('privateNote' in customer).toBe(false)
    expect('privateNote' in store).toBe(false)
    // Customer never sees the internal proceeds-hold flag or responsibility.
    expect('holdsStoreProceeds' in customer).toBe(false)
    expect('responsibility' in customer).toBe(false)
  })

  it('advertises only state-valid Store commands', () => {
    expect(projectIncidentForStore({ ...row, type: 'ITEM_MISSING', state: 'AWAITING_STORE' }).permittedCommands)
      .toEqual(['REFUND_EXACT', 'START_CORRECTION', 'CONTEST'])
    expect(projectIncidentForStore({ ...row, type: 'GOODS_DAMAGED_IN_TRANSIT', state: 'IN_CORRECTION' }).permittedCommands)
      .toEqual(['CREATE_CORRECTION_RUN', 'WAIVE_RETURN'])
    expect(projectIncidentForStore({ ...row, closedAt: new Date(), outcome: 'NO_REFUND', state: 'RESOLVED' }).permittedCommands)
      .toEqual([])
  })

  it('exposes the private safety narrative to Driver and ADMIN only', () => {
    expect(projectIncidentForDriver(row, row.originUserId!).privateNote).toBe('aggressive dog at the gate')
    expect(projectIncidentForDriver(row, crypto.randomUUID()).privateNote).toBeNull()
    expect(projectIncidentForAdmin(row).privateNote).toBe('aggressive dog at the gate')
    expect(projectIncidentForAdmin(row).responsibility).toBe('DRIVER')
  })

  it('emits ISO timestamps and the public reason code for all roles', () => {
    for (const p of [projectIncidentForCustomer(row), projectIncidentForStore(row), projectIncidentForDriver(row, row.originUserId!)]) {
      expect(p.createdAt).toBe('2026-07-22T12:00:00.000Z')
      expect(p.publicReasonCode).toBe('SAFETY_STOP')
      expect(p.type).toBe('UNSAFE_DELIVERY')
    }
  })
})

describe('rescue point visibility', () => {
  const point = { lat: -23.5, lng: -46.6 }
  it('reveals exact coordinates only to the assigned Driver and ADMIN during active work', () => {
    expect(projectRescuePoint(point, { role: 'ADMIN' }, true)).toEqual(point)
    expect(projectRescuePoint(point, { role: 'DRIVER', isAssignedRescuer: true }, true)).toEqual(point)
    expect(projectRescuePoint(point, { role: 'DRIVER', isAssignedRescuer: false }, true)).toBeNull()
    expect(projectRescuePoint(point, { role: 'STORE' }, true)).toBeNull()
    expect(projectRescuePoint(point, { role: 'CUSTOMER' }, true)).toBeNull()
  })
  it('hides coordinates once work is no longer active', () => {
    expect(projectRescuePoint(point, { role: 'ADMIN' }, false)).toBeNull()
    expect(projectRescuePoint(point, { role: 'DRIVER', isAssignedRescuer: true }, false)).toBeNull()
  })
})
