import { integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { users } from './users'

export const platformSettings = pgTable('platform_settings', {
  id: text('id').primaryKey(),
  storeAcceptanceTimeoutMinutes: integer('store_acceptance_timeout_minutes').notNull(),
  delayedCancellationMinutes: integer('delayed_cancellation_minutes').notNull(),
  amendmentResponseTimeoutMinutes: integer('amendment_response_timeout_minutes').default(10).notNull(),
  returnRouteBonusPercent: integer('return_route_bonus_percent').notNull(),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const platformSettingEvents = pgTable('platform_setting_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  key: text('key').notNull(),
  previousValue: integer('previous_value').notNull(),
  newValue: integer('new_value').notNull(),
  actorUserId: uuid('actor_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  requestId: text('request_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})
