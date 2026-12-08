import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ErrorBox, Loading } from '../components/States';
import { StatusBadge } from '../components/StatusBadge';
import { useI18n } from '../i18n';
import { ApiError, api, type EventDetail as Detail } from '../lib/api';
import { useApi } from '../lib/useApi';

export default function EventDetail() {
  const { id = '' } = useParams();
  const { t, dateTime } = useI18n();
  const { data, error, loading, reload } = useApi<Detail>(`/events/${encodeURIComponent(id)}`);
  const [retry, setRetry] = useState<{ busy: boolean; message?: string; tone?: 'good' | 'critical' }>({ busy: false });

  const runRetry = async () => {
    if (!window.confirm(t('event.retryConfirm'))) return;
    setRetry({ busy: true });
    try {
      await api(`/events/${encodeURIComponent(id)}/retry`, { method: 'POST' });
      setRetry({ busy: false, message: t('event.retried'), tone: 'good' });
    } catch (err) {
      setRetry({ busy: false, message: err instanceof ApiError && err.status === 409 ? t('event.nothingToRetry') : t('common.error'), tone: 'critical' });
    }
    reload();
  };

  return (
    <section>
      <Link to="/events" className="back">
        ← {t('event.back')}
      </Link>
      {loading && !data && <Loading />}
      {error ? <ErrorBox onRetry={reload} /> : null}
      {data && (
        <>
          <div className="title-row">
            <h1>
              {t('event.title')} <span className="mono muted">{data.event.type}</span>
            </h1>
            <StatusBadge kind="event" value={data.event.status} />
            {data.canRetry && (
              <button type="button" className="primary" onClick={runRetry} disabled={retry.busy}>
                {retry.busy ? t('event.retrying') : t('event.retry')}
              </button>
            )}
          </div>
          {retry.message && (
            <div className={`notice notice-${retry.tone}`} role="status">
              {retry.message}
            </div>
          )}

          <div className="grid-2">
            <div className="card">
              <dl className="facts">
                <dt>ID</dt>
                <dd className="mono">{data.event.id}</dd>
                <dt>{t('events.source')}</dt>
                <dd>{data.event.source}</dd>
                <dt>{t('event.externalId')}</dt>
                <dd className="mono">{data.event.externalId}</dd>
                <dt>{t('event.received')}</dt>
                <dd>{dateTime(data.event.createdAt)}</dd>
                <dt>{t('event.updated')}</dt>
                <dd>{dateTime(data.event.updatedAt)}</dd>
                <dt>{t('events.attempts')}</dt>
                <dd>{data.event.attempts}</dd>
                {data.event.lastError && (
                  <>
                    <dt>{t('event.lastError')}</dt>
                    <dd className="error-text">{data.event.lastError}</dd>
                  </>
                )}
              </dl>
            </div>
            <div className="card">
              <h2>{t('event.contact')}</h2>
              {data.contact ? (
                <dl className="facts">
                  <dt>{t('event.email')}</dt>
                  <dd>
                    <Link to={`/events?q=${encodeURIComponent(data.contact.email)}`}>{data.contact.email}</Link>
                  </dd>
                  <dt>{t('event.plexaiUserId')}</dt>
                  <dd className="mono">{data.contact.plexaiUserId ?? t('common.none')}</dd>
                  <dt>{t('event.ghlContactId')}</dt>
                  <dd className="mono">{data.contact.ghlContactId ?? t('common.none')}</dd>
                </dl>
              ) : (
                <p className="muted">{t('event.noContact')}</p>
              )}
            </div>
          </div>

          <div className="card flush">
            <h2 className="pad">{t('event.jobs')}</h2>
            {data.jobs.length === 0 ? (
              <p className="muted pad">{t('event.noJobs')}</p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>{t('event.queue')}</th>
                    <th>{t('event.state')}</th>
                    <th className="num">{t('events.attempts')}</th>
                    <th>{t('event.received')}</th>
                    <th>{t('event.error')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.jobs.map((j) => (
                    <tr key={j.id}>
                      <td className="mono">{j.queue}</td>
                      <td>
                        <StatusBadge kind="job" value={j.state} />
                      </td>
                      <td className="num">
                        {j.attempts}/{j.maxAttempts}
                      </td>
                      <td className="nowrap">{dateTime(j.createdOn)}</td>
                      <td>
                        {j.error && <div className="error-text">{j.error}</div>}
                        {j.permanent && j.state === 'failed' && <div className="muted small">{t('event.permanent')}</div>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <details className="card">
            <summary>{t('event.payload')}</summary>
            <pre className="payload">{JSON.stringify(data.event.payload, null, 2)}</pre>
          </details>
        </>
      )}
    </section>
  );
}
