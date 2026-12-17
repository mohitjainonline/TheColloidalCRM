import { api, ApiError, getSession } from './api';

/**
 * N13 One Admin: the admin session (opened with the 2-step code) lives in this tab only (sessionStorage) and is sent as
 * X-Admin-Session with the normal login. The server ends it after 30 minutes without use.
 */
const KEY = 'one.adminSession';
export const getAdminSession = () => { try { return sessionStorage.getItem(KEY); } catch { return null; } };
export const setAdminSession = (t: string) => { try { sessionStorage.setItem(KEY, t); } catch { /* private mode */ } };
export const clearAdminSession = () => { try { sessionStorage.removeItem(KEY); } catch { /* ignore */ } };

export const SESSION_ENDED = new Set(['admin_session_required', 'admin_session_expired']);

export function adminApi<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const t = getAdminSession();
  return api<T>(path, { ...opts, headers: t ? { 'x-admin-session': t } : {} }).catch((e) => {
    if (e instanceof ApiError && SESSION_ENDED.has(e.code)) { clearAdminSession(); window.dispatchEvent(new Event('one-admin-ended')); }
    throw e;
  });
}

/** A screenshot (or any admin file) as an object URL: fetched with the login and the admin session. */
export async function adminBlobUrl(path: string): Promise<string | null> {
  const s = getSession(); const t = getAdminSession();
  const r = await fetch(`/api${path}`, { headers: { ...(s ? { authorization: `Bearer ${s.accessToken}` } : {}), ...(t ? { 'x-admin-session': t } : {}) } });
  if (!r.ok) return null;
  return URL.createObjectURL(await r.blob());
}

export const bytes = (n: number | null | undefined) => n == null ? '—' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
export const when = (v: string | Date | null | undefined) => v ? new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
