import { useMemo, useState } from 'react';
import { useI18n } from '../i18n';

interface Day {
  day: string;
  total: number;
  failed: number;
}

// Stacked bars per day: "not failed" (series blue) + "failed" (status critical, which is what it
// means). Palette validated in light and dark (scripts/validate_palette.js: CVD ΔE 24.8, all pass).
// One y-axis, baseline-anchored bars with a rounded top end, a 2px surface gap between segments,
// legend always shown (two series), hover tooltip per day, and a table view.
const W = 720;
const H = 220;
const PAD = { top: 12, right: 8, bottom: 26, left: 36 };

/** Smallest 1/2/5 x 10^k that is >= n (so the top gridline is a round number close to the data). */
function niceMax(n: number) {
  if (n <= 4) return 4;
  const pow = 10 ** Math.floor(Math.log10(n));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * pow >= n) return m * pow;
  return 10 * pow;
}

export function DailyChart({ data, days }: { data: Day[]; days: number }) {
  const { t, number, lang } = useI18n();
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);

  // Fill in days with no events so the x-axis is continuous.
  const series = useMemo(() => {
    const byDay = new Map(data.map((d) => [d.day, d]));
    const out: Day[] = [];
    const today = new Date();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i)).toISOString().slice(0, 10);
      out.push(byDay.get(d) ?? { day: d, total: 0, failed: 0 });
    }
    return out;
  }, [data, days]);

  const max = niceMax(Math.max(...series.map((d) => d.total), 0));
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const slot = plotW / series.length;
  const barW = Math.max(4, Math.min(28, slot * 0.6));
  const y = (v: number) => PAD.top + plotH - (v / max) * plotH;
  const fmtDay = (d: string) => new Intl.DateTimeFormat(lang === 'fr' ? 'fr-CA' : 'en-CA', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(d));
  const labelEvery = Math.ceil(series.length / 7);
  const hovered = hover !== null ? series[hover] : undefined;

  return (
    <figure className="chart">
      <figcaption className="chart-head">
        <span className="chart-title">{t('overview.daily', { days })}</span>
        <span className="legend">
          <span className="legend-item">
            <span className="swatch swatch-ok" aria-hidden="true" />
            {t('overview.series.ok')}
          </span>
          <span className="legend-item">
            <span className="swatch swatch-failed" aria-hidden="true" />
            {t('overview.series.failed')}
          </span>
          <button type="button" className="link" onClick={() => setTable((v) => !v)}>
            {table ? t('common.hideTable') : t('common.showTable')}
          </button>
        </span>
      </figcaption>

      <div className="chart-plot" onMouseLeave={() => setHover(null)}>
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t('overview.daily', { days })}>
          {[0, 0.5, 1].map((f) => (
            <g key={f}>
              <line className="grid" x1={PAD.left} x2={W - PAD.right} y1={y(max * f)} y2={y(max * f)} />
              <text className="axis" x={PAD.left - 6} y={y(max * f) + 4} textAnchor="end">
                {number(max * f)}
              </text>
            </g>
          ))}
          {series.map((d, i) => {
            const cx = PAD.left + slot * i + slot / 2;
            const ok = d.total - d.failed;
            const okTop = y(ok);
            const gap = d.failed > 0 && ok > 0 ? 2 : 0;
            return (
              <g key={d.day} className={hover === i ? 'bar hovered' : 'bar'}>
                {ok > 0 && <Bar x={cx - barW / 2} y={okTop} w={barW} h={y(0) - okTop} roundTop={d.failed === 0} className="seg-ok" />}
                {d.failed > 0 && <Bar x={cx - barW / 2} y={y(d.total)} w={barW} h={okTop - y(d.total) - gap} roundTop className="seg-failed" />}
                {i % labelEvery === 0 && (
                  <text className="axis" x={cx} y={H - 8} textAnchor="middle">
                    {fmtDay(d.day)}
                  </text>
                )}
                {/* Hit target: the whole column, bigger than the bar. */}
                <rect x={PAD.left + slot * i} y={PAD.top} width={slot} height={plotH} fill="transparent" onMouseEnter={() => setHover(i)} />
              </g>
            );
          })}
          <line className="baseline" x1={PAD.left} x2={W - PAD.right} y1={y(0)} y2={y(0)} />
        </svg>
        {hovered && hover !== null && (
          <div className="tooltip" style={{ left: `${((PAD.left + slot * hover + slot / 2) / W) * 100}%` }} role="status">
            <strong>{fmtDay(hovered.day)}</strong>
            <span>
              <span className="swatch swatch-ok" aria-hidden="true" /> {t('common.labelValue', { label: t('overview.series.ok'), value: number(hovered.total - hovered.failed) })}
            </span>
            <span>
              <span className="swatch swatch-failed" aria-hidden="true" /> {t('common.labelValue', { label: t('overview.series.failed'), value: number(hovered.failed) })}
            </span>
          </div>
        )}
      </div>

      {table && (
        <table className="table compact">
          <thead>
            <tr>
              <th>{t('overview.day')}</th>
              <th className="num">{t('overview.total')}</th>
              <th className="num">{t('overview.series.failed')}</th>
            </tr>
          </thead>
          <tbody>
            {series.map((d) => (
              <tr key={d.day}>
                <td>{fmtDay(d.day)}</td>
                <td className="num">{number(d.total)}</td>
                <td className="num">{number(d.failed)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </figure>
  );
}

/** A bar segment with a 4px rounded top end and a square bottom (anchored to what's below). */
function Bar({ x, y, w, h, roundTop, className }: { x: number; y: number; w: number; h: number; roundTop: boolean; className: string }) {
  if (h <= 0) return null;
  const r = roundTop ? Math.min(4, w / 2, h) : 0;
  const d = `M${x},${y + h} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${y + h} Z`;
  return <path d={d} className={className} />;
}
