import { NavLink, Outlet } from 'react-router-dom';
import { useI18n, type Lang } from '../i18n';
import { useAuth } from '../lib/auth';

const NAV = [
  ['/', 'nav.overview'],
  ['/events', 'nav.events'],
  ['/connections', 'nav.connections'],
  ['/mappings', 'nav.mappings'],
  ['/settings', 'nav.settings'],
] as const;

export function LangSwitch() {
  const { lang, setLang, t } = useI18n();
  return (
    <div className="lang" role="group" aria-label={t('nav.language')}>
      {(['en', 'fr'] as Lang[]).map((l) => (
        <button key={l} type="button" className={l === lang ? 'active' : ''} aria-pressed={l === lang} onClick={() => setLang(l)}>
          {l.toUpperCase()}
        </button>
      ))}
    </div>
  );
}

export function Layout() {
  const { t } = useI18n();
  const { current, logout } = useAuth();
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">{t('app.name')}</div>
        <nav>
          {NAV.map(([to, key]) => (
            <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => (isActive ? 'nav active' : 'nav')}>
              {t(key)}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-foot">
          <LangSwitch />
          <div className="muted small">{current?.admin.email}</div>
          <button type="button" className="link" onClick={logout}>
            {t('nav.signOut')}
          </button>
        </div>
      </aside>
      <main className="content">
        <Outlet />
      </main>
    </div>
  );
}
