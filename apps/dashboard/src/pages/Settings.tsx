import { useState, type FormEvent } from 'react';
import { LangSwitch } from '../components/Layout';
import { useI18n } from '../i18n';
import { ApiError, api } from '../lib/api';
import { useAuth } from '../lib/auth';

export default function Settings() {
  const { t } = useI18n();
  const { current } = useAuth();
  const [result, setResult] = useState<{ tone: 'good' | 'critical'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const formEl = e.currentTarget;
    const form = new FormData(formEl);
    const newPassword = String(form.get('newPassword'));
    if (newPassword.length < 12) return setResult({ tone: 'critical', text: t('settings.weakPassword') });
    setBusy(true);
    try {
      await api('/auth/password', { method: 'POST', body: { currentPassword: String(form.get('currentPassword')), newPassword } });
      formEl.reset();
      setResult({ tone: 'good', text: t('settings.saved') });
    } catch (err) {
      setResult({ tone: 'critical', text: err instanceof ApiError && err.status === 401 ? t('settings.wrongPassword') : t('common.error') });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h1>{t('settings.title')}</h1>
      <div className="grid-2">
        <div className="card">
          <h2>{t('settings.language')}</h2>
          <LangSwitch />
          <h2>{t('settings.account')}</h2>
          <dl className="facts">
            <dt>{t('login.email')}</dt>
            <dd>{current?.admin.email}</dd>
            <dt>{t('settings.role')}</dt>
            <dd>{current?.admin.role}</dd>
          </dl>
        </div>
        <form className="card stack" onSubmit={submit}>
          <h2>{t('settings.changePassword')}</h2>
          <label>
            {t('settings.currentPassword')}
            <input name="currentPassword" type="password" autoComplete="current-password" required />
          </label>
          <label>
            {t('settings.newPassword')}
            <input name="newPassword" type="password" autoComplete="new-password" minLength={12} required />
          </label>
          {result && (
            <div className={`notice notice-${result.tone}`} role="status">
              {result.text}
            </div>
          )}
          <button type="submit" className="primary" disabled={busy}>
            {t('settings.save')}
          </button>
        </form>
      </div>
    </section>
  );
}
