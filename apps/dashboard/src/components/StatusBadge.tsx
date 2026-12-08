import { useI18n } from '../i18n';

// Status is never shown by colour alone: every badge has an icon and a text label (the colour is
// only on the icon). Status colours are reserved for state and never used for data series.
type Tone = 'good' | 'warning' | 'serious' | 'critical' | 'neutral';
const ICON: Record<Tone, string> = { good: '✓', warning: '!', serious: '↻', critical: '✕', neutral: '•' };

const EVENT: Record<string, Tone> = { done: 'good', failed: 'critical', processing: 'neutral', pending: 'neutral' };
const HEALTH: Record<string, Tone> = { ok: 'good', degraded: 'warning', failing: 'critical', idle: 'neutral' };
const JOB: Record<string, Tone> = { completed: 'good', failed: 'critical', retry: 'serious', active: 'neutral', created: 'neutral', cancelled: 'neutral' };

export function StatusBadge({ kind, value }: { kind: 'event' | 'health' | 'job'; value: string }) {
  const { t } = useI18n();
  const tone = (kind === 'event' ? EVENT : kind === 'health' ? HEALTH : JOB)[value] ?? 'neutral';
  const label = t(`${kind === 'event' ? 'status' : kind}.${value}`);
  return (
    <span className={`badge badge-${tone}`}>
      <span className="badge-icon" aria-hidden="true">
        {ICON[tone]}
      </span>
      {label}
    </span>
  );
}
