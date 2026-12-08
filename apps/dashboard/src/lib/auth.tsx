import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, session, setUnauthorizedHandler, type Session } from './api';

interface Auth {
  current: Session | null;
  login: (email: string, password: string) => Promise<void>;
  logout: () => void;
}

const Ctx = createContext<Auth | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [current, setCurrent] = useState<Session | null>(() => session.get());
  const logout = useCallback(() => {
    session.clear();
    setCurrent(null);
  }, []);

  useEffect(() => setUnauthorizedHandler(logout), [logout]);
  // Sign out when the token expires while the tab is open.
  useEffect(() => {
    if (!current) return;
    const ms = new Date(current.expiresAt).getTime() - Date.now();
    const timer = setTimeout(logout, Math.max(0, Math.min(ms, 2 ** 31 - 1)));
    return () => clearTimeout(timer);
  }, [current, logout]);

  const value = useMemo<Auth>(
    () => ({
      current,
      logout,
      login: async (email, password) => {
        const s = await api<Session>('/auth/login', { method: 'POST', body: { email, password } });
        session.set(s);
        setCurrent(s);
      },
    }),
    [current, logout],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): Auth {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useAuth outside AuthProvider');
  return ctx;
}
