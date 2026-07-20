import { pgEnum } from 'drizzle-orm/pg-core'
import {
  CUSTOMER_HANDOFF_CODE_MODES,
  HANDOFF_ATTEMPT_PURPOSES,
  PICKUP_CONFIRMATION_MODES,
} from '@delivery/shared'

// ORDER-HANDOFF-02: enums live in a dependency-free module so users/stores/orders/
// batches and the handoff tables can all reference them without an import cycle.
export const customerHandoffCodeMode = pgEnum('customer_handoff_code_mode', CUSTOMER_HANDOFF_CODE_MODES)
export const pickupConfirmationMode = pgEnum('pickup_confirmation_mode', PICKUP_CONFIRMATION_MODES)
export const handoffAttemptPurpose = pgEnum('handoff_attempt_purpose', HANDOFF_ATTEMPT_PURPOSES)
