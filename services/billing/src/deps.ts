import type { PrismaClient } from '@plexai-mw/db';
import type { QueueClient } from '@plexai-mw/queue';
import type { StripeProvider } from './providers/stripe.js';

export interface BillingDeps {
  prisma: PrismaClient;
  queue: QueueClient;
  stripe: Pick<StripeProvider, 'verifyCheckoutSession' | 'verifyInvoice' | 'failedPayment' | 'refund'>;
  now?: () => Date;
}
