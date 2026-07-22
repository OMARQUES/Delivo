import {
  boolean, check, doublePrecision, integer, jsonb, pgEnum, pgTable, real, text,
  timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { users } from './users'
import { pickupConfirmationMode } from './handoff-enums'

export const deliveryFeeMode = pgEnum('delivery_fee_mode', ['FIXED', 'DISTANCE'])
export const storeSecurityStatus = pgEnum('store_security_status', ['ACTIVE', 'SUSPENDED', 'CLOSED', 'PENDING_ACTIVATION'])

export const stores = pgTable(
  'stores',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    category: text('category').notNull(),
    phone: text('phone').notNull(),
    city: text('city').notNull(),
    addressText: text('address_text').notNull(),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    /** SEC-UPLOAD-01: chave canônica imutável `logos/v1/<uuid>.webp` no BUCKET público. */
    logoKey: text('logo_key'),
    /** Tamanho canônico do WebP servido; par coerente com `logo_key` (ambos nulos ou não). */
    logoSizeBytes: integer('logo_size_bytes'),
    pixKey: text('pix_key'),
    /** basis points: 1000 = 10%; default 0 evita cobrança sem acordo */
    commissionBps: integer('commission_bps').notNull().default(0),
    deliveryFeeMode: deliveryFeeMode('delivery_fee_mode').notNull().default('FIXED'),
    deliveryFixedFeeCents: integer('delivery_fixed_fee_cents'),
    deliveryMinFeeCents: integer('delivery_min_fee_cents'),
    deliveryPerKmCents: integer('delivery_per_km_cents'),
    deliveryMaxKm: real('delivery_max_km'),
    minOrderCents: integer('min_order_cents'),
    /** [min,max] minutos */
    deliveryEtaMinutes: jsonb('delivery_eta_minutes').$type<[number, number] | null>(),
    pickupEtaMinutes: jsonb('pickup_eta_minutes').$type<[number, number] | null>(),
    /** [{dow,open,close}] */
    openingHours: jsonb('opening_hours').$type<{ dow: number; open: string; close: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    isPaused: boolean('is_paused').notNull().default(false),
    // ORDER-HANDOFF-02: Store pickup-proof preference (default CLICK). The effective
    // mode is snapshotted at assignment; changing this never rewrites an active order.
    pickupConfirmationMode: pickupConfirmationMode('pickup_confirmation_mode').notNull().default('CLICK'),
    securityStatus: storeSecurityStatus('security_status').notNull().default('ACTIVE'),
    // OPS-EXCEPTIONS-01: ADMIN-only per-Store post-delivery claim-window override in minutes
    // (10 min .. 7 days). null => platform default. Store cannot edit this risk setting.
    postDeliveryClaimWindowMinutes: integer('post_delivery_claim_window_minutes'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('stores_slug_unique').on(sql`lower(${t.slug})`),
    uniqueIndex('stores_owner_unique').on(t.ownerUserId),
    // SEC-UPLOAD-01: chave e tamanho do logo são um par coerente (ambos nulos ou ambos presentes).
    check(
      'stores_logo_key_size_coherent',
      sql`(${t.logoKey} is null and ${t.logoSizeBytes} is null) or (${t.logoKey} is not null and ${t.logoSizeBytes} is not null)`,
    ),
    check('stores_logo_size_bytes_valid', sql`${t.logoSizeBytes} is null or ${t.logoSizeBytes} between 1 and 2097152`),
    check(
      'stores_logo_key_canonical',
      sql`${t.logoKey} is null or ${t.logoKey} ~ '^logos/v1/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.webp$'`,
    ),
    // OPS-EXCEPTIONS-01: claim-window override bounds 10 minutes .. 7 days (10080 min).
    check(
      'stores_claim_window_minutes_valid',
      sql`${t.postDeliveryClaimWindowMinutes} is null or ${t.postDeliveryClaimWindowMinutes} between 10 and 10080`,
    ),
  ],
)
