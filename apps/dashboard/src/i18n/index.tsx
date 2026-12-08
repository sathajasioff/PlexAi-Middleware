import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import en from './en.json';
import fr from './fr.json';

export type Lang = 'en' | 'fr';
export type MessageKey = keyof typeof en;
const DICTS: Record<Lang, Record<MessageKey, string>> = { en, fr };
const KEY = 'plexai-mw.lang';

function initialLang(): Lang {
  const saved = localStorage.getItem(KEY);
  if (saved === 'en' || saved === 'fr') return saved;
  return navigator.language.toLowerCase().startsWith('fr') ? 'fr' : 'en';
}

interface I18n {
  lang: Lang;
  setLang: (l: Lang) => void;
  /** Translate; `{name}` placeholders are filled from `vars`. Unknown keys show the key. */
  t: (key: MessageKey | string, vars?: Record<string, string | number>) => string;
  /** Locale-aware date/time and numbers. */
  dateTime: (iso: string | null) => string;
  number: (n: number, options?: Intl.NumberFormatOptions) => string;
}

const Ctx = createContext<I18n | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const setLang = useCallback((l: Lang) => {
    localStorage.setItem(KEY, l);
    document.documentElement.lang = l;
    setLangState(l);
  }, []);
  const value = useMemo<I18n>(() => {
    const locale = lang === 'fr' ? 'fr-CA' : 'en-CA';
    const dtf = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
    document.documentElement.lang = lang;
    return {
      lang,
      setLang,
      t: (key, vars) => {
        const msg = (DICTS[lang] as Record<string, string>)[key] ?? key;
        return vars ? msg.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? `{${k}}`)) : msg;
      },
      dateTime: (iso) => (iso ? dtf.format(new Date(iso)) : '—'),
      number: (n, options) => new Intl.NumberFormat(locale, options).format(n),
    };
  }, [lang, setLang]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useI18n outside I18nProvider');
  return ctx;
}
