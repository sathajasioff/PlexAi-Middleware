import { useI18n } from '../i18n';

export function Loading() {
  const { t } = useI18n();
  return <p className="muted" role="status">{t('common.loading')}</p>;
}

export function ErrorBox({ onRetry }: { onRetry?: () => void }) {
  const { t } = useI18n();
  return (
    <div className="notice notice-critical" role="alert">
      {t('common.error')}{' '}
      {onRetry && (
        <button type="button" className="link" onClick={onRetry}>
          {t('common.retry')}
        </button>
      )}
    </div>
  );
}
