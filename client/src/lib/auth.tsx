import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, apiPost, setUnauthorizedHandler } from './api';

export type SessionUser = {
  id: string;
  email: string;
  full_name: string;
  role: string;
  phone?: string | null;
  job_title?: string | null;
  mfa_enabled?: boolean;
  company_id?: string | null;
  company_name?: string | null;
  plan_code?: string | null;
  company_status?: string | null;
};

export type Me = {
  user: SessionUser;
  permissions: string[];
  isPlatform: boolean;
  employeeId?: string | null;
};

export type LoginOutcome =
  | { ok: true }
  | { ok: false; mfaRequired: true; challenge: string };

type AuthState = {
  me: Me | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  verifyMfa: (challenge: string, code: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  can: (perm: string) => boolean;
};

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const data = await api<Me>('/auth/me');
      setMe(data);
    } catch {
      setMe(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    setUnauthorizedHandler(() => setMe(null));
  }, [refresh]);

  const login = useCallback(async (email: string, password: string) => {
    const res = await apiPost<{ mfaRequired?: boolean; challenge?: string }>('/auth/login', { email, password });
    if (res.mfaRequired && res.challenge) {
      throw { mfaChallenge: res.challenge } as { mfaChallenge: string };
    }
    await refresh();
  }, [refresh]);

  const verifyMfa = useCallback(async (challenge: string, code: string) => {
    await apiPost('/auth/mfa/verify', { challenge, code });
    await refresh();
  }, [refresh]);

  const logout = useCallback(async () => {
    try {
      await apiPost('/auth/logout');
    } catch {
      /* session may already be gone */
    }
    setMe(null);
  }, []);

  const can = useCallback((perm: string) => !!me && (me.isPlatform || me.permissions.includes(perm)), [me]);

  const value = useMemo<AuthState>(
    () => ({ me, loading, login, verifyMfa, logout, refresh, can }),
    [me, loading, login, verifyMfa, logout, refresh, can],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
