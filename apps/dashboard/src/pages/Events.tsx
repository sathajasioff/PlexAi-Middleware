import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ErrorBox, Loading } from '../components/States';
import { StatusBadge } from '../components/StatusBadge';
import { useI18n } from '../i18n';
import { api, type EventRow } from '../lib/api';

const STATUSES = ['failed', 'pending', 'processing', 'done'] as const;
const SOURCES = ['ghl', 'plexai', 'stripe', 'billing'] as const;

export default function Events() {
  const { t, dateTime } = useI18n();
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const status = params.get('status') ?? '';
  const source = params.get('source') ?? '';
  const [rows, setRows] = useState<EventRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [nonce, setNonce] = useState(0);

  const query = (after?: string) => {
    const p = new URLSearchParams();
    if (q) p.set('q', q);
    if (status) p.set('status', status);
    if (source) p.set('source', source);
    if (after) p.set('cursor', after);
    return `/events?${p.toString()}`;
  };

  useEffect(() => {
    const ctrl = new AbortController();
    setState('loading');
    api<{ events: EventRow[]; nextCursor: string | null }>(query(), { signal: ctrl.signal })
      .then((r) => {
        setRows(r.events);
        setCursor(r.nextCursor);
        setState('ready');
      })
      .catch(() => !ctrl.signal.aborted && setState('error'));
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, status, source, nonce]);

  const loadMore = async () => {
    if (!cursor) return;
    const r = await api<{ events: EventRow[]; nextCursor: string | null }>(query(cursor));
    setRows((prev) => [...prev, ...r.events]);
    setCursor(r.nextCursor);
  };

  const update = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next);
  };

  const search = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    update('q', String(new FormData(e.currentTarget).get('q') ?? '').trim());
  };

  return (
    <section>
      <h1>{t('events.title')}</h1>
      <form className="filters" onSubmit={search} role="search">
        <input name="q" type="search" defaultValue={q} key={q} placeholder={t('events.search')} aria-label={t('events.search')} />
        <button type="submit" className="primary">
          {t('events.searchButton')}
        </button>
        <select value={status} onChange={(e) => update('status', e.target.value)} aria-label={t('events.status')}>
          <option value="">{t('events.allStatuses')}</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {t(`status.${s}`)}
            </option>
          ))}
        </select>
        <select value={source} onChange={(e) => update('source', e.target.value)} aria-label={t('events.source')}>
          <option value="">{t('events.allSources')}</option>
          {SOURCES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </form>

      {state === 'loading' && <Loading />}
      {state === 'error' && <ErrorBox onRetry={() => setNonce((n) => n + 1)} />}
      {state === 'ready' && rows.length === 0 && <p className="muted">{t('events.empty')}</p>}
      {state === 'ready' && rows.length > 0 && (
        <div className="card flush">
          <table className="table">
            <thead>
              <tr>
                <th>{t('events.time')}</th>
                <th>{t('events.source')}</th>
                <th>{t('events.type')}</th>
                <th>{t('events.status')}</th>
                <th className="num">{t('events.attempts')}</th>
                <th>{t('events.lastError')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => (
                <tr key={e.id}>
                  <td className="nowrap">
                    <Link to={`/events/${e.id}`}>{dateTime(e.createdAt)}</Link>
                  </td>
                  <td>{e.source}</td>
                  <td className="mono">{e.type}</td>
                  <td>
                    <StatusBadge kind="event" value={e.status} />
                  </td>
                  <td className="num">{e.attempts}</td>
                  <td className="error-cell" title={e.lastError ?? undefined}>
                    {e.lastError ?? ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {cursor && (
            <div className="load-more">
              <button type="button" onClick={loadMore}>
                {t('events.loadMore')}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
