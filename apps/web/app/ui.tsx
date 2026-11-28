'use client';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api';

// ---------------------------------------------------------------- formatting and friendly words
export const money = (v: string | number | null | undefined) =>
  v === null || v === undefined || v === '' ? '—' : new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(Number(v));
export const day = (v: unknown) => (v ? new Date(String(v)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
export const ORDER_STATUS: Record<string, [string, string]> = {
  pending_approval: ['Needs approval', 'warn'], confirmed: ['Confirmed', 'info'], processing: ['Being packed', 'info'], dispatched: ['On the way', 'info'],
  delivered: ['Delivered', 'ok'], completed: ['Completed', 'ok'], cancelled: ['Cancelled', 'bad'], draft: ['Draft', '']
};
export const INVOICE_STATUS: Record<string, [string, string]> = { issued: ['Unpaid', 'warn'], partially_paid: ['Part paid', 'info'], paid: ['Paid', 'ok'], void: ['Cancelled', 'bad'] };
export function Status({ map, value }: { map: Record<string, [string, string]>; value: string }) {
  const [label, tone] = map[value] ?? [value, ''];
  return <span className={`badge ${tone}`}>{label}</span>;
}

// ---------------------------------------------------------------- toasts
type Toast = { id: number; text: string; bad?: boolean };
const ToastCtx = createContext<(text: string, bad?: boolean) => void>(() => {});
export const useToast = () => useContext(ToastCtx);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const push = useCallback((text: string, bad = false) => {
    const id = Date.now() + Math.random();
    setItems((x) => [...x, { id, text, bad }]);
    setTimeout(() => setItems((x) => x.filter((t) => t.id !== id)), bad ? 6000 : 3500);
  }, []);
  return <ToastCtx.Provider value={push}>{children}<div className="toasts" aria-live="polite">{items.map((t) => <div key={t.id} className={`toast ${t.bad ? 'bad' : ''}`}>{t.text}</div>)}</div></ToastCtx.Provider>;
}

// ---------------------------------------------------------------- building blocks
export function Modal({ title, onClose, children, footer, wide }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <header><h2>{title}</h2><button className="x" onClick={onClose} aria-label="Close">×</button></header>
        <div className="body">{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </div>
  );
}
export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}
export function Empty({ icon, title, text, action }: { icon: string; title: string; text: string; action?: ReactNode }) {
  return <div className="empty"><div className="big">{icon}</div><h3>{title}</h3><p>{text}</p>{action}</div>;
}
export function PageHead({ title, sub, actions }: { title: string; sub?: string; actions?: ReactNode }) {
  return <div className="pagehead"><div><h1>{title}</h1>{sub && <div className="sub">{sub}</div>}</div><div className="row">{actions}</div></div>;
}

// ---------------------------------------------------------------- workspace (what the person has switched on, what they have done so far)
export interface PluginRow { slug: string; name: string; tagline: string; description: string; icon: string; adds: string[]; setup: 'none' | 'connect'; runtime: 'core' | 'container'; ui?: { bundle: string; nav: { label: string; path: string; icon: string }[] }; guide: string[]; priceMonthlyInr: number | null; trialDays: number; dependsOn: string[]; missingDependencies: string[]; status: string | null; access: 'full' | 'read_only' | null; trialEndsAt: string | null; currentPeriodEnd: string | null; cancelAtPeriodEnd: boolean; paid: boolean; installed: boolean; connected: number; needsSetup: boolean }
export interface Workspace { name: string; apps: string[]; profileComplete: boolean; dataStore: { connected: boolean; status: string | null }; counts: { customers: number; products: number; orders: number; invoices: number } | null; dataUnavailable: boolean }
interface Ctx { ws: Workspace | null; plugins: PluginRow[]; has: (slug: string) => boolean; refresh: () => Promise<void> }
const WsCtx = createContext<Ctx>({ ws: null, plugins: [], has: () => false, refresh: async () => {} });
export const useWorkspace = () => useContext(WsCtx);
export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [ws, setWs] = useState<Workspace | null>(null);
  const [plugins, setPlugins] = useState<PluginRow[]>([]);
  const refresh = useCallback(async () => {
    const [w, p] = await Promise.all([api('/v1/workspace').catch(() => null), api('/v1/marketplace/apps').catch(() => ({ data: [] }))]);
    if (w) setWs(w);
    setPlugins(p.data);
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  return <WsCtx.Provider value={{ ws, plugins, has: (s) => !!ws?.apps.includes(s), refresh }}>{children}</WsCtx.Provider>;
}

/** A page that belongs to an app: friendly nudge instead of an error when the app is off. */
export function NeedsApp({ slug, children }: { slug: string; children: ReactNode }) {
  const { ws, plugins, has } = useWorkspace();
  if (!ws) return null;
  if (has(slug)) return <>{children}</>;
  const p = plugins.find((x) => x.slug === slug);
  return <Empty icon={p?.icon ?? '🧩'} title={`${p?.name ?? 'This app'} is not added yet`} text={p?.tagline ?? 'Add it from the Apps page.'} action={<a href="/app/apps" className="primary" style={{ textDecoration: 'none', display: 'inline-block', padding: '10px 18px', borderRadius: 9 }}>Go to Apps</a>} />;
}

/** Download a file the API protects with the login token (a plain link cannot send it). */
export async function openProtected(path: string) {
  const { getSession } = await import('../lib/api');
  const s = getSession();
  const r = await fetch(`/api${path}`, { headers: s ? { authorization: `Bearer ${s.accessToken}` } : {} });
  if (!r.ok) throw new Error('Could not open the file');
  window.open(URL.createObjectURL(await r.blob()), '_blank');
}
