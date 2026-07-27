import { boolean, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { users } from './users'

export const platformSettings = pgTable('platform_settings', {
  id: text('id').primaryKey(),
  storeAcceptanceTimeoutMinutes: integer('store_acceptance_timeout_minutes').notNull(),
  delayedCancellationMinutes: integer('delayed_cancellation_minutes').notNull(),
  amendmentResponseTimeoutMinutes: integer('amendment_response_timeout_minutes').default(10).notNull(),
  returnRouteBonusPercent: integer('return_route_bonus_percent').notNull(),
  // ORDER-HANDOFF-02: while true, a general-pool NONE preference is raised to CLICK.
  generalPoolPickupProofRequired: boolean('general_pool_pickup_proof_required').notNull().default(true),
  // OPS-EXCEPTIONS-01: ADMIN global incident-timer overrides in minutes. null => the
  // environment default applies, so a freshly reset database is env-correct without backfill.
  itemClaimWindowMinutes: integer('item_claim_window_minutes'),
  incidentStoreResponseMinutes: integer('incident_store_response_minutes'),
  routeChangeResponseMinutes: integer('route_change_response_minutes'),
  deliveryContactMinutes: integer('delivery_contact_minutes'),
  driverNoShowMinutes: integer('driver_no_show_minutes'),
  rescueSourceWaitMinutes: integer('rescue_source_wait_minutes'),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const platformSettingEvents = pgTable('platform_setting_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  key: text('key').notNull(),
  // ORDER-HANDOFF-02: text so the audit table represents numeric and boolean settings.
  previousValue: text('previous_value').notNull(),
  newValue: text('new_value').notNull(),
  actorUserId: uuid('actor_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  requestId: text('request_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})
