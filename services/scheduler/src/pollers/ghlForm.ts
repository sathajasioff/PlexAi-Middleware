import type { GhlFormSubmission } from '@plexai-mw/clients';
import { GhlFormSubmittedSchema, type Language, type Plan } from '@plexai-mw/contracts';
import type { z } from 'zod';
import type { SchedulerSettings } from '../deps.js';

export type FormSubmitted = z.output<typeof GhlFormSubmittedSchema>;

const PLANS: Record<string, Plan> = {
  '6_months': '6_months',
  '6months': '6_months',
  '6_month': '6_months',
  six_months: '6_months',
  '6_mois': '6_months',
  '1_year': '1_year',
  '1year': '1_year',
  '12_months': '1_year',
  one_year: '1_year',
  annual: '1_year',
  yearly: '1_year',
  '1_an': '1_year',
  '1_annee': '1_year',
};

const LANGUAGES: Record<string, Language> = {
  en: 'en',
  english: 'en',
  anglais: 'en',
  fr: 'fr',
  french: 'fr',
  francais: 'fr',
};

/** "6 Months" / "6-months" -> "6_months"; "Français" -> "francais". */
function normalise(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const s = String(value)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return s || undefined;
}

/** A submitted field by key: `others[key]` (case-insensitive), then the top-level field. */
function field(sub: GhlFormSubmission, key: string): unknown {
  const others = sub.others ?? {};
  if (key in others) return others[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(others)) if (k.toLowerCase() === lower) return v;
  return (sub as Record<string, unknown>)[key];
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Turn a GHL form submission into a `form.submitted` event.
 * ASSUMPTION (verify with real credentials): email, name and phone are standard fields (top level
 * or `others.email` / `full_name` / `first_name` + `last_name` / `phone`); plan and language are
 * custom fields whose keys are configured (GHL_FORM_FIELD_PLAN / GHL_FORM_FIELD_LANGUAGE).
 * Returns the problems (field names only, never values) when the submission can't be used.
 */
export function submissionToEvent(
  sub: GhlFormSubmission,
  settings: SchedulerSettings['ghlForm'],
): { ok: true; event: FormSubmitted } | { ok: false; problems: string[] } {
  const first = text(field(sub, 'first_name'));
  const last = text(field(sub, 'last_name'));
  const email = text(sub.email) ?? text(field(sub, 'email'));
  const name = text(sub.name) ?? text(field(sub, 'full_name')) ?? text([first, last].filter(Boolean).join(' ')) ?? email?.split('@')[0];
  const rawPlan = normalise(field(sub, settings.planField));
  const rawLanguage = normalise(field(sub, settings.languageField));

  const candidate = {
    type: 'form.submitted' as const,
    contactId: sub.contactId ?? undefined,
    email,
    name,
    phone: text(field(sub, 'phone')) ?? null,
    selectedPlan: rawPlan ? (PLANS[rawPlan] ?? rawPlan) : undefined,
    language: rawLanguage ? (LANGUAGES[rawLanguage] ?? rawLanguage) : settings.defaultLanguage,
  };
  const parsed = GhlFormSubmittedSchema.safeParse(candidate);
  if (parsed.success) return { ok: true, event: parsed.data };
  const names: Record<string, string> = { selectedPlan: settings.planField, language: settings.languageField };
  const problems = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? '(root)')))].map((p) => `${names[p] ?? p} missing or invalid`);
  return { ok: false, problems };
}
