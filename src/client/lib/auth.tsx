import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from './api';
import { ACCENT_COLORS, BACKGROUND_THEMES, type AuthUser, type UserPreferences } from '../../shared/types';

function hexToRgb(hex: string): string {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const num = parseInt(full, 16);
  if (Number.isNaN(num)) return '11, 87, 208';
  return `${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}`;
}

/** Applies theme, accent, background and density preferences to the document root. */
export function applyPreferences(prefs: Pick<UserPreferences, 'theme' | 'accent' | 'background' | 'density'>): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const prefersDark = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const resolved = prefs.theme === 'system' ? (prefersDark ? 'dark' : 'light') : prefs.theme;
  root.dataset.theme = resolved;
  root.dataset.themePref = prefs.theme;
  root.dataset.density = prefs.density || 'default';
  root.dataset.background = prefs.background || 'default';
  const accent = ACCENT_COLORS.find((c) => c.id === prefs.accent)?.value || ACCENT_COLORS[0].value;
  const background = BACKGROUND_THEMES.find((b) => b.id === prefs.background) || BACKGROUND_THEMES[0];
  root.style.setProperty('--accent', accent);
  root.style.setProperty('--accent-rgb', hexToRgb(accent));
  root.style.setProperty('--app-bg-light', background.light);
  root.style.setProperty('--app-bg-dark', background.dark);
}

interface AuthContextValue {
  user: AuthUser | null;
  loading: boolean;
  refresh: () => Promise<AuthUser | null>;
  logout: () => Promise<void>;
  can: (permission: string) => boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

interface MeResponse {
  user: AuthUser;
  csrf_token: string;
  session_id: string;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);
  const userRef = useRef<AuthUser | null>(null);
  userRef.current = user;

  const refresh = useCallback(async (): Promise<AuthUser | null> => {
    try {
      const res = await api<MeResponse>('/api/auth/me');
      setUser(res.user);
      return res.user;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setUser(null);
        return null;
      }
      // Network errors leave the current user as-is when we already have one.
      if (!userRef.current) setUser(null);
      return userRef.current;
    }
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      await refresh();
      if (active) setLoading(false);
    })();
    return () => {
      active = false;
    };
  }, [refresh]);

  useEffect(() => {
    if (user) applyPreferences(user.preferences);
  }, [user]);

  // Re-apply "system" theme when the OS colour scheme changes.
  useEffect(() => {
    if (!user || user.preferences.theme !== 'system' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyPreferences(user.preferences);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, [user]);

  const logout = useCallback(async () => {
    try {
      await api('/api/auth/logout', { method: 'POST', body: {} });
    } catch {
      // Clear the local state even if the session already expired.
    }
    setUser(null);
    document.documentElement.dataset.theme = 'light';
  }, []);

  const can = useCallback(
    (permission: string) => {
      if (!user) return false;
      if (user.role === 'super_admin') return true;
      return user.permissions.includes(permission);
    },
    [user],
  );

  const value = useMemo<AuthContextValue>(() => ({ user, loading, refresh, logout, can }), [user, loading, refresh, logout, can]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
