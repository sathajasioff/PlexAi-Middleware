import { Link } from 'react-router-dom';
import { DailyChart } from '../components/DailyChart';
import { ErrorBox, Loading } from '../components/States';
import { useI18n } from '../i18n';
import type { Stats } from '../lib/api';
import { useApi } from '../lib/useApi';

const DAYS = 14;

export default function Overview() {
  const { t, number } = useI18n();
  const { data, error, loading, reload } = useApi<Stats>(`/stats?days=${DAYS}`);

  return (
    <section>
      <h1>{t('overview.title')}</h1>
      {loading && !data && <Loading />}
      {error ? <ErrorBox onRetry={reload} /> : null}
      {data && (
        <>
          <div className="tiles">
            <Tile label={t('overview.received24h')} value={number(data.last24h.received)} />
            <Tile label={t('overview.failed24h')} value={number(data.last24h.failed)} />
            <Tile label={t('overview.failureRate')} value={number(data.last24h.failureRate, { style: 'percent', maximumFractionDigits: 1 })} />
            <Tile label={t('overview.stuck')} value={number(data.stuck)} />
          </div>

          {(data.totals.failed ?? 0) > 0 && (
            <div className="notice notice-critical">
              <span aria-hidden="true">✕ </span>
              <strong>{t('common.labelValue', { label: t('overview.failedTotal'), value: number(data.totals.failed ?? 0) })}</strong> ·{' '}
              <Link to="/events?status=failed">{t('overview.viewFailed')}</Link>
            </div>
          )}

          <div className="card">
            {data.daily.length === 0 ? <p className="muted">{t('overview.noData')}</p> : <DailyChart data={data.daily} days={DAYS} />}
          </div>

          <div className="card">
            <h2>{t('overview.bySource', { days: DAYS })}</h2>
            <table className="table compact">
              <tbody>
                {Object.entries(data.bySource).map(([source, count]) => (
                  <tr key={source}>
                    <td>
                      <Link to={`/events?source=${encodeURIComponent(source)}`}>{source}</Link>
                    </td>
                    <td className="num">{number(count)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="tile">
      <div className="tile-value">{value}</div>
      <div className="tile-label">{label}</div>
    </div>
  );
}
