export type Session = { accessToken: string; refreshToken: string; tenantId: string };
const KEY = 'crm.session';

export const getSession = (): Session | null => { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; } };
export const setSession = (s: Session) => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* private mode */ } };
export const clearSession = () => { try { localStorage.removeItem(KEY); } catch { /* ignore */ } };

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

/** Permissions are read from the access token only to hide menu items; the server enforces them. */
export function perms(): string[] {
  const s = getSession();
  if (!s) return [];
  try { return JSON.parse(atob(s.accessToken.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))).perms ?? []; } catch { return []; }
}
export const can = (p: string) => { const l = perms(); return l.includes('*') || l.includes(p); };

let refreshing: Promise<boolean> | null = null;
/**
 * One refresh at a time across ALL tabs (Web Locks): tabs share the session in localStorage, so a tab that waited
 * re-reads it and uses the token another tab just got instead of sending the old one again (which the server would
 * take as a stolen token). If the refresh really fails, the session is over: go to the login page.
 */
async function refresh(): Promise<boolean> {
  const before = getSession();
  if (!before) return false;
  const run = async (): Promise<boolean> => {
    const s = getSession();
    if (!s) return false;
    if (s.refreshToken !== before.refreshToken) return true;   // another tab refreshed while we waited
    try {
      const r = await fetch('/api/v1/auth/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refreshToken: s.refreshToken }) });
      if (r.ok) { setSession(await r.json()); return true; }
      if (r.status === 401) {
        const now = getSession();
        if (now && now.refreshToken !== s.refreshToken) return true;   // another tab won the race
        sessionOver();
      }
      return false;
    } catch { return false; }
  };
  const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: { request: (n: string, f: () => Promise<boolean>) => Promise<unknown> } }).locks : undefined;
  refreshing ??= (locks ? (locks.request('one-auth-refresh', run) as unknown as Promise<boolean>) : run()).finally(() => { refreshing = null; });
  return refreshing;
}
function sessionOver() {
  if (typeof window === 'undefined') return;
  clearSession();
  if (!window.location.pathname.startsWith('/login')) window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}&expired=1`;
}

/** Like api(), but never throws for an HTTP error: returns the status and the body (JSON when it is JSON, else text). */
export async function apiRaw(path: string, opts: { method?: string; body?: unknown } = {}): Promise<{ status: number; data: unknown; type: string }> {
  const go = () => {
    const s = getSession();
    return fetch(`/api${path}`, {
      method: opts.method ?? 'GET',
      headers: { ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(s ? { authorization: `Bearer ${s.accessToken}` } : {}) },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    });
  };
  let r = await go();
  if (r.status === 401 && (await refresh())) r = await go();
  const type = r.headers.get('content-type') ?? '';
  const data = r.status === 204 ? null : type.includes('json') ? await r.json().catch(() => null) : await r.text();
  return { status: r.status, data, type };
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<T> {
  const go = () => {
    const s = getSession();
    return fetch(`/api${path}`, {
      method: opts.method ?? (opts.body ? 'POST' : 'GET'),
      headers: { ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(s ? { authorization: `Bearer ${s.accessToken}` } : {}), ...opts.headers },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    });
  };
  let r = await go();
  if (r.status === 401 && (await refresh())) r = await go();
  if (r.status === 204) return undefined as T;
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, data?.error?.code ?? 'error', data?.error?.message ?? `Request failed (${r.status})`);
  return data as T;
}

/** Sends a file as the raw request body (e.g. a product photo); same login and errors as api(). */
export async function apiUpload<T = any>(path: string, file: Blob): Promise<T> {
  const go = () => {
    const s = getSession();
    return fetch(`/api${path}`, { method: 'POST', headers: { 'content-type': file.type || 'application/octet-stream', ...(s ? { authorization: `Bearer ${s.accessToken}` } : {}) }, body: file });
  };
  let r = await go();
  if (r.status === 401 && (await refresh())) r = await go();
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, data?.error?.code ?? 'error', data?.error?.message ?? (r.status === 413 ? 'The photo is too large (at most 5 MB).' : `Upload failed (${r.status})`));
  return data as T;
}

export const errText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');

/** crypto.randomUUID only exists on HTTPS/localhost; this works on plain HTTP too (used for Idempotency-Keys). */
export function uuid(): string {
  const c = typeof crypto !== 'undefined' ? crypto : undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (c && c.getRandomValues) c.getRandomValues(b); else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
