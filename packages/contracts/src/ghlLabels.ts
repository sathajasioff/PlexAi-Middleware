// Names the middleware writes into GHL: tags, pipeline stages and custom field keys.
// They must match what exists in the GHL location (create them there first).
// ASSUMPTION: names proposed by the middleware team; to be confirmed with Ciftron. Phase 6
// (dashboard Mappings, `FieldMapping` table) will make them editable without a deploy.

export const GHL_TAGS = {
  /** GHL form signup: PlexAi account created, waiting for payment. */
  pendingPayment: 'plexai - pending payment',
  /** Account created directly in PlexAi (`user.registered`). */
  registered: 'plexai - registered',
  firstLogin: 'plexai - first login',
  inactive: (days: number) => `plexai - inactive ${days}d`,
  renewed: 'plexai - renewed',
  expired: 'plexai - expired',
  cancelled: 'plexai - cancelled',
  /** Verified payment: one tag per plan. */
  customer: (plan: '6_months' | '1_year') => (plan === '1_year' ? 'plexai - customer 1 year' : 'plexai - customer 6 months'),
  paymentFailed: 'plexai - payment failed',
  refunded: 'plexai - refunded',
} as const;

/** Every tag that describes the current plan state; cleared when the state changes. */
export const GHL_PLAN_STATE_TAGS = [
  GHL_TAGS.pendingPayment,
  GHL_TAGS.customer('6_months'),
  GHL_TAGS.customer('1_year'),
  GHL_TAGS.expired,
  GHL_TAGS.cancelled,
  GHL_TAGS.paymentFailed,
  GHL_TAGS.refunded,
] as const;

/** Stage names in the pipeline set by `GHL_PIPELINE_ID` (matched case-insensitively). */
export const GHL_STAGES = {
  pendingPayment: 'Pending Payment',
  customer: 'Customer',
  expired: 'Expired',
} as const;

/** Contact custom field keys. */
export const GHL_FIELDS = {
  plexaiUserId: 'plexai_user_id',
  plexaiStatus: 'plexai_status',
  plan: 'plexai_plan',
  planEndsAt: 'plexai_plan_ends_at',
  lastLogin: 'plexai_last_login',
} as const;
