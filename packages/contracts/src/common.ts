import { z } from 'zod';

/** PlexAi plans sold through GHL. Matches `Subscription.plan` in the db schema. */
export const PlanSchema = z.enum(['6_months', '1_year']);
export type Plan = z.infer<typeof PlanSchema>;

/** Dashboard and messaging are bilingual EN/FR. */
export const LanguageSchema = z.enum(['en', 'fr']);
export type Language = z.infer<typeof LanguageSchema>;

/** ISO-8601 timestamp with timezone offset, e.g. 2026-01-31T12:00:00Z. */
export const IsoDateTimeSchema = z.iso.datetime({ offset: true });

/** Emails are compared case-insensitively everywhere (ContactMap dedupe). */
export const EmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email());

/** ISO-4217 currency code, upper case. */
export const CurrencySchema = z
  .string()
  .length(3)
  .transform((c) => c.toUpperCase());

export const NonEmptyString = z.string().trim().min(1);
