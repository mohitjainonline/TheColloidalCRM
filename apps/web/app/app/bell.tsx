'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '../../lib/api';

type N = { id: string; source: string; kind: string; title: string; body: string | null; link: string | null; count: number; updated_at: string; read: boolean };
const DESKTOP_KEY = 'crm.desktopAlerts';
const day = (d: Date) => d.toDateString();
const when = (v: string) => { const d = new Date(v); return day(d) === day(new Date()) ? d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }); };

/**
 * The notification center in the shell's top bar: what the workspace's apps told this person (core keeps them; who sees
 * what is decided there). Checked every 20 s while the tab is visible and when it comes back; the count also shows in
 * the tab title. Desktop alerts (opt-in) for new ones while the tab is in the background.
 */
export function Bell() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<N[]>([]);
  const [unread, setUnread] = useState(0);
  const [desktop, setDesktop] = useState(false);
  const known = useRef<Map<string, string> | null>(null);     // id -> updated_at already seen (no desktop alert for old ones)
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => { try { setDesktop(localStorage.getItem(DESKTOP_KEY) === '1' && typeof Notification !== 'undefined' && Notification.permission === 'granted'); } catch { /* ignore */ } }, []);

  const go = useCallback((n: N) => {
    setOpen(false);
    api('/v1/notifications/read', { body: { ids: [n.id] } }).catch(() => {});
    setItems((l) => l.map((x) => (x.id === n.id ? { ...x, read: true } : x))); setUnread((u) => Math.max(0, u - (n.read ? 0 : 1)));
    if (n.link) router.push(n.link);
  }, [router]);

  const load = useCallback(async () => {
    let r: { unread: number; data: N[] };
    try { r = await api('/v1/notifications?limit=30'); } catch { return; }
    setItems(r.data); setUnread(r.unread);
    const prev = known.current;
    known.current = new Map(r.data.map((n) => [n.id, n.updated_at]));
    if (!prev || !desktop || document.visibilityState === 'visible') return;
    for (const n of r.data) {
      if (n.read || prev.get(n.id) === n.updated_at) continue;
      try { const d = new Notification(n.count > 1 ? `${n.title} (${n.count})` : n.title, { body: n.body ?? undefined, tag: n.id }); d.onclick = () => { window.focus(); go(n); d.close(); }; } catch { /* not allowed */ }
    }
  }, [desktop, go]);

  useEffect(() => {
    load();
    const t = setInterval(() => { if (document.visibilityState === 'visible' || desktop) load(); }, 20_000);
    const back = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', back);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', back); };
  }, [load, desktop]);
  useEffect(() => { const base = document.title.replace(/^\(\d+\) /, ''); document.title = unread ? `(${unread}) ${base}` : base; }, [unread]);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close); return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const allRead = async () => { await api('/v1/notifications/read', { body: { all: true } }).catch(() => {}); setItems((l) => l.map((x) => ({ ...x, read: true }))); setUnread(0); };
  const enableDesktop = async () => {
    if (typeof Notification === 'undefined') return;
    const p = await Notification.requestPermission();
    const on = p === 'granted'; setDesktop(on);
    try { localStorage.setItem(DESKTOP_KEY, on ? '1' : '0'); } catch { /* ignore */ }
  };
  const today = items.filter((n) => day(new Date(n.updated_at)) === day(new Date()));
  const earlier = items.filter((n) => day(new Date(n.updated_at)) !== day(new Date()));
  const row = (n: N) => (
    <button key={n.id} className={`bell-item ${n.read ? '' : 'unread'}`} onClick={() => go(n)}>
      <div className="bell-top"><b>{n.title}{n.count > 1 ? ` (${n.count})` : ''}</b><span className="muted">{when(n.updated_at)}</span></div>
      {n.body && <div className="muted bell-body">{n.body}</div>}
    </button>
  );
  return (
    <div className="bell" ref={box}>
      <button className="ghost small" aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`} onClick={() => setOpen(!open)}>🔔{unread > 0 && <span className="bell-count">{unread > 99 ? '99+' : unread}</span>}</button>
      {open && <div className="bell-panel" role="dialog" aria-label="Notifications">
        <div className="bell-head"><b>Notifications</b>{unread > 0 && <button className="linkish" onClick={allRead}>Mark all read</button>}</div>
        {!items.length && <p className="muted" style={{ padding: '8px 14px' }}>Nothing new. New WhatsApp messages and other updates from your apps show up here.</p>}
        {today.length > 0 && <><div className="bell-group">Today</div>{today.map(row)}</>}
        {earlier.length > 0 && <><div className="bell-group">Earlier</div>{earlier.map(row)}</>}
        {typeof Notification !== 'undefined' && !desktop && <div className="bell-foot"><button className="linkish" onClick={enableDesktop}>Turn on desktop alerts</button><span className="muted"> for new messages while One is in the background</span></div>}
      </div>}
    </div>
  );
}
