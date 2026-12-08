// Names the middleware writes into GHL: tags, pipeline stages and custom field keys.
// They must match what exists in the GHL location (create them there first).
// ASSUMPTION: names proposed by the middleware team; to be confirmed with Ciftron.
// Changed in code only (decided in Phase 6); the dashboard's Mappings page shows them read-only
// from `GHL_MAPPINGS` below.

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

/**
 * Read-only catalog of everything the middleware writes into GHL, for the dashboard's Mappings
 * page. `key` identifies the trigger; the dashboard translates it (EN/FR) into "when this happens".
 */
export interface GhlMapping {
  key: string;
  kind: 'tag' | 'stage' | 'field';
  ghlName: string;
}

export const GHL_MAPPINGS: readonly GhlMapping[] = [
  { key: 'tag.pendingPayment', kind: 'tag', ghlName: GHL_TAGS.pendingPayment },
  { key: 'tag.registered', kind: 'tag', ghlName: GHL_TAGS.registered },
  { key: 'tag.firstLogin', kind: 'tag', ghlName: GHL_TAGS.firstLogin },
  { key: 'tag.inactive', kind: 'tag', ghlName: GHL_TAGS.inactive(0).replace('0d', '{days}d') },
  { key: 'tag.customer6', kind: 'tag', ghlName: GHL_TAGS.customer('6_months') },
  { key: 'tag.customer12', kind: 'tag', ghlName: GHL_TAGS.customer('1_year') },
  { key: 'tag.renewed', kind: 'tag', ghlName: GHL_TAGS.renewed },
  { key: 'tag.expired', kind: 'tag', ghlName: GHL_TAGS.expired },
  { key: 'tag.cancelled', kind: 'tag', ghlName: GHL_TAGS.cancelled },
  { key: 'tag.paymentFailed', kind: 'tag', ghlName: GHL_TAGS.paymentFailed },
  { key: 'tag.refunded', kind: 'tag', ghlName: GHL_TAGS.refunded },
  { key: 'stage.pendingPayment', kind: 'stage', ghlName: GHL_STAGES.pendingPayment },
  { key: 'stage.customer', kind: 'stage', ghlName: GHL_STAGES.customer },
  { key: 'stage.expired', kind: 'stage', ghlName: GHL_STAGES.expired },
  { key: 'field.plexaiUserId', kind: 'field', ghlName: GHL_FIELDS.plexaiUserId },
  { key: 'field.plexaiStatus', kind: 'field', ghlName: GHL_FIELDS.plexaiStatus },
  { key: 'field.plan', kind: 'field', ghlName: GHL_FIELDS.plan },
  { key: 'field.planEndsAt', kind: 'field', ghlName: GHL_FIELDS.planEndsAt },
  { key: 'field.lastLogin', kind: 'field', ghlName: GHL_FIELDS.lastLogin },
];
