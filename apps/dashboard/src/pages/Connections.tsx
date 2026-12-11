import { ErrorBox, Loading } from '../components/States';
import { StatusBadge } from '../components/StatusBadge';
import { useI18n } from '../i18n';
import type { Integration } from '../lib/api';
import { useApi } from '../lib/useApi';

export default function Connections() {
  const { t, dateTime, number } = useI18n();
  const { data, error, loading, reload } = useApi<{ integrations: Integration[] }>('/connections');

  return (
    <section>
      <h1>{t('connections.title')}</h1>
      <p className="muted intro">{t('connections.intro')}</p>
      {loading && !data && <Loading />}
      {error ? <ErrorBox onRetry={reload} /> : null}
      <div className="grid-2">
        {data?.integrations.map((i) => (
          <div className="card" key={i.key}>
            <div className="title-row">
              <h2>{t(`connections.${i.key}`)}</h2>
              <StatusBadge kind="health" value={i.status} />
            </div>
            <dl className="facts facts-dates">
              <dt>{t('connections.completed24h')}</dt>
              <dd>{number(i.completed24h)}</dd>
              <dt>{t('connections.failed24h')}</dt>
              <dd>{number(i.failed24h)}</dd>
              <dt>{t('connections.retrying')}</dt>
              <dd>{number(i.retrying)}</dd>
              <dt>{t('connections.queued')}</dt>
              <dd>{number(i.queued)}</dd>
              <dt>{t('connections.lastSuccess')}</dt>
              <dd>{i.lastSuccessAt ? dateTime(i.lastSuccessAt) : t('common.never')}</dd>
              <dt>{t('connections.lastFailure')}</dt>
              <dd>
                {i.lastFailureAt ? dateTime(i.lastFailureAt) : t('common.never')}
                {i.lastError && <div className="error-text">{i.lastError}</div>}
              </dd>
              {i.poll && (
                <>
                  <dt>{t('connections.lastPoll')}</dt>
                  <dd>
                    {i.poll.lastSuccessAt ? dateTime(i.poll.lastSuccessAt) : t('common.never')}
                    {i.poll.lastError && (
                      <div className="error-text">
                        {t('common.labelValue', { label: t('connections.pollError'), value: i.poll.lastError })}
                      </div>
                    )}
                  </dd>
                </>
              )}
            </dl>
          </div>
        ))}
      </div>
    </section>
  );
}
