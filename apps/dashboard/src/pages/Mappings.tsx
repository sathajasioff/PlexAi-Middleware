import { useState } from 'react';
import { ErrorBox, Loading } from '../components/States';
import { useI18n } from '../i18n';
import type { Mapping } from '../lib/api';
import { useApi } from '../lib/useApi';

const KINDS = ['tag', 'stage', 'field'] as const;

export default function Mappings() {
  const { t } = useI18n();
  const { data, error, loading, reload } = useApi<{ mappings: Mapping[] }>('/mappings');
  const [copied, setCopied] = useState<string | null>(null);

  const copy = async (text: string) => {
    await navigator.clipboard.writeText(text);
    setCopied(text);
    setTimeout(() => setCopied((c) => (c === text ? null : c)), 1500);
  };

  return (
    <section>
      <h1>{t('mappings.title')}</h1>
      <p className="muted intro">{t('mappings.intro')}</p>
      {loading && !data && <Loading />}
      {error ? <ErrorBox onRetry={reload} /> : null}
      {data &&
        KINDS.map((kind) => (
          <div className="card flush" key={kind}>
            <h2 className="pad">{t(`mappings.kind.${kind}`)}</h2>
            <table className="table mapping">
              <thead>
                <tr>
                  <th>{t('mappings.ghlName')}</th>
                  <th>{t('mappings.when')}</th>
                </tr>
              </thead>
              <tbody>
                {data.mappings
                  .filter((m) => m.kind === kind)
                  .map((m) => (
                    <tr key={m.key}>
                      <td className="nowrap">
                        <code>{m.ghlName}</code>{' '}
                        <button type="button" className="link small" onClick={() => void copy(m.ghlName)}>
                          {copied === m.ghlName ? t('common.copied') : t('common.copy')}
                        </button>
                      </td>
                      <td>{t(`mapping.${m.key}`, { days: 'N' })}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        ))}
    </section>
  );
}
