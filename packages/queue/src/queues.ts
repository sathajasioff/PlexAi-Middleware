import { JobSchemas } from '@plexai-mw/contracts';
import { defineQueue, type QueueDef } from './policy.js';

// Central list of queues. Services never call each other directly; they only publish to and
// subscribe from these queues (CLAUDE.md rule 1). Payload schemas live in `packages/contracts`.

export const QUEUES = {
  // ghl-sync: more retries, because GHL answers 429 under load and we back off (rule 9).
  ghlUpsertContact: defineQueue('ghl.upsertContact', JobSchemas['ghl.upsertContact'], { retryLimit: 8 }),
  ghlApplyTags: defineQueue('ghl.applyTags', JobSchemas['ghl.applyTags'], { retryLimit: 8 }),
  ghlUpdatePipeline: defineQueue('ghl.updatePipeline', JobSchemas['ghl.updatePipeline'], { retryLimit: 8 }),
  ghlHandlePlexaiEvent: defineQueue('ghl.handlePlexaiEvent', JobSchemas['ghl.handlePlexaiEvent'], { retryLimit: 8 }),
  ghlUpdateCustomFields: defineQueue('ghl.updateCustomFields', JobSchemas['ghl.updateCustomFields'], {
    retryLimit: 8,
  }),

  // plexai-sync
  plexaiCreateUser: defineQueue('plexai.createUser', JobSchemas['plexai.createUser']),
  plexaiUpdateStatus: defineQueue('plexai.updateStatus', JobSchemas['plexai.updateStatus']),
  plexaiActivatePlan: defineQueue('plexai.activatePlan', JobSchemas['plexai.activatePlan']),

  // billing
  billingVerifyPayment: defineQueue('billing.verifyPayment', JobSchemas['billing.verifyPayment']),
  billingHandleRenewal: defineQueue('billing.handleRenewal', JobSchemas['billing.handleRenewal']),
  billingHandleExpiry: defineQueue('billing.handleExpiry', JobSchemas['billing.handleExpiry']),
  billingExpirySweep: defineQueue('billing.expirySweep', JobSchemas['billing.expirySweep'], { retryLimit: 1 }),

  // notification: alerts are time-sensitive; fewer, quicker retries. Not monitored, so a failing
  // alert never raises another alert.
  notificationSendAlert: defineQueue(
    'notification.sendAlert',
    JobSchemas['notification.sendAlert'],
    { retryLimit: 3, retryDelay: 5 },
    { monitored: false },
  ),
} as const satisfies Record<string, QueueDef>;

export type QueueKey = keyof typeof QUEUES;
export const ALL_QUEUES: QueueDef[] = Object.values(QUEUES);
