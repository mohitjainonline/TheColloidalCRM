'use client';
import { createContext, useCallback, useContext, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { api, errText, getSession } from '../../lib/api';
import { adminApi, clearAdminSession, getAdminSession, setAdminSession } from '../../lib/admin';
import '../crm.css';

/**
 * N13 One Admin: the platform owner's console. Own layout (not the business app's menu). Shown only to a listed admin
 * who has passed 2-step in this tab; the server checks all of it again on every request.
 */
type Me = { admin: false } | { admin: true; email: string; twoStep: 'on' | 'off'; ipAllowed: boolean; lockedUntil: string | null };
const MeCtx = createContext<{ email: string }>({ email: '' });
export const useAdmin = () => useContext(MeCtx);

const NAV = [
  { href: '/admin', label: 'Businesses', icon: '🏢' },
  { href: '/admin/health', label: 'Health', icon: '🩺' },
  { href: '/admin/backups', label: 'Backups', icon: '🗄️' },
  { href: '/admin/feedback', label: 'Feedback', icon: '💬' },
  { href: '/admin/coupons', label: 'Coupons', icon: '🎟️' },
  { href: '/admin/tester', label: 'Tester', icon: '🧪' },
  { href: '/admin/audit', label: 'Audit log', icon: '📜' }
];

const css = `.adm{min-height:100vh;background:var(--bg,#f6f7f9)}.adm-top{display:flex;align-items:center;gap:12px;padding:10px 18px;background:#111827;color:#fff;flex-wrap:wrap}
.adm-top b{font-size:1.05rem}.adm-top .sp{flex:1}.adm-top a{color:#d1d5db;text-decoration:none;padding:6px 10px;border-radius:8px;white-space:nowrap}.adm-top a.on{background:#374151;color:#fff}
.adm-top button{background:transparent;color:#d1d5db;border:1px solid #4b5563;border-radius:8px;padding:5px 10px}.adm-main{max-width:1180px;margin:0 auto;padding:18px}
.adm-gate{max-width:440px;margin:8vh auto;padding:0 16px}.adm-gate .card{padding:22px}.adm-qr svg{width:200px;height:200px}.adm-codes{display:grid;grid-template-columns:repeat(2,1fr);gap:6px;font-family:monospace;font-size:1.05rem}
.adm-nav{display:flex;gap:4px;overflow-x:auto;max-width:100%}.adm-main .row>.card.stat{flex:1 1 140px;padding:12px 14px}
@media(max-width:860px){.adm-main table[data-rt] td.wrap{flex-wrap:wrap;justify-content:flex-end;gap:4px}}
@media(max-width:700px){.adm-top{padding:8px 10px}.adm-top .who{display:none}.adm-main{padding:10px}}`;

function Gate({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [err, setErr] = useState('');
  const [inside, setInside] = useState(false);
  const load = useCallback(() => {
    if (!getSession()) { setMe({ admin: false }); return; }
    api<Me>('/v1/admin/me').then((m) => { setMe(m); setInside(!!getAdminSession()); }).catch((e) => setErr(errText(e)));
  }, []);
  useEffect(() => { load(); const end = () => setInside(false); window.addEventListener('one-admin-ended', end); return () => window.removeEventListener('one-admin-ended', end); }, [load]);

  if (err) return <div className="adm-gate"><div className="card"><div className="err">{err}</div></div></div>;
  if (!me) return <div className="adm-gate"><p className="muted">Loading…</p></div>;
  if (!getSession()) return <div className="adm-gate"><div className="card"><h2 style={{ marginTop: 0 }}>One Admin</h2><p>Sign in to One first, then open this page again.</p><a className="primary" href="/login">Sign in</a></div></div>;
  if (!me.admin) return <div className="adm-gate"><div className="card"><h2 style={{ marginTop: 0 }}>Not available</h2><p className="muted">This page is only for the One team.</p><Link href="/app">Back to One</Link></div></div>;
  if (!me.ipAllowed) return <div className="adm-gate"><div className="card"><h2 style={{ marginTop: 0 }}>Not from this network</h2><p className="muted">One Admin can be opened only from the allowed network.</p></div></div>;
  if (me.twoStep === 'off') return <SetUp onDone={() => { setInside(true); load(); }} />;
  if (!inside) return <Code onDone={() => setInside(true)} lockedUntil={me.lockedUntil} />;
  return <MeCtx.Provider value={{ email: me.email }}>{children}</MeCtx.Provider>;
}

function SetUp({ onDone }: { onDone: () => void }) {
  const [s, setS] = useState<{ secret: string; qrSvg: string } | null>(null);
  const [code, setCode] = useState(''); const [err, setErr] = useState(''); const [codes, setCodes] = useState<string[] | null>(null);
  async function start() { setErr(''); try { setS(await api('/v1/admin/2fa/setup', { method: 'POST' })); } catch (e) { setErr(errText(e)); } }
  async function enable(e: FormEvent) {
    e.preventDefault(); setErr('');
    try { const r = await api('/v1/admin/2fa/enable', { body: { code: code.trim() } }); setAdminSession(r.adminSession); setCodes(r.backupCodes); } catch (x) { setErr(errText(x)); }
  }
  if (codes) return <div className="adm-gate"><div className="card"><h2 style={{ marginTop: 0 }}>2-step is on ✅</h2>
    <p><b>Save these 10 backup codes now</b> (password manager or paper). Each opens One Admin once if your phone is lost. They are not shown again.</p>
    <div className="adm-codes">{codes.map((c) => <span key={c}>{c}</span>)}</div>
    <p><button className="primary" onClick={onDone}>I saved them, open One Admin</button></p></div></div>;
  return <div className="adm-gate"><div className="card"><h2 style={{ marginTop: 0 }}>Set up 2-step</h2>
    <p className="muted">One Admin always asks for a code from an authenticator app (Google Authenticator, Microsoft Authenticator or Authy) on your phone.</p>
    {!s ? <p><button className="primary" onClick={start}>Start</button></p> : <form onSubmit={enable}>
      <ol style={{ paddingLeft: 18 }}><li>Open the authenticator app and scan this code:</li></ol>
      <div className="adm-qr" dangerouslySetInnerHTML={{ __html: s.qrSvg }} />
      <p className="muted" style={{ fontSize: '.85rem' }}>Can't scan? Type this key: <code style={{ wordBreak: 'break-all' }}>{s.secret}</code></p>
      <ol start={2} style={{ paddingLeft: 18 }}><li>Type the 6 digits the app shows:</li></ol>
      <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} style={{ fontSize: '1.3rem', letterSpacing: 4, width: 160 }} />
      <p><button className="primary" disabled={code.length !== 6}>Turn on 2-step</button></p></form>}
    {err && <div className="err">{err}</div>}</div></div>;
}

function Code({ onDone, lockedUntil }: { onDone: () => void; lockedUntil: string | null }) {
  const [code, setCode] = useState(''); const [backup, setBackup] = useState(false); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  async function go(e: FormEvent) {
    e.preventDefault(); setErr(''); setBusy(true);
    try { const r = await api('/v1/admin/session', { body: backup ? { backupCode: code.trim() } : { code: code.trim() } }); setAdminSession(r.adminSession); onDone(); }
    catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  return <div className="adm-gate"><form className="card" onSubmit={go}><h2 style={{ marginTop: 0 }}>One Admin</h2>
    {lockedUntil && <div className="notice">Too many wrong codes. Try again after {new Date(lockedUntil).toLocaleTimeString('en-IN')}.</div>}
    <p className="muted">{backup ? 'Type one of your backup codes (each works once).' : 'Type the 6-digit code from your authenticator app.'}</p>
    <input autoFocus inputMode={backup ? 'text' : 'numeric'} autoComplete="one-time-code" value={code} onChange={(e) => setCode(backup ? e.target.value : e.target.value.replace(/\D/g, '').slice(0, 6))} style={{ fontSize: '1.3rem', letterSpacing: backup ? 1 : 4, width: 200 }} />
    <p><button className="primary" disabled={busy || (!backup && code.length !== 6) || (backup && code.trim().length < 8)}>{busy ? 'Checking…' : 'Open'}</button>{' '}
      <button type="button" className="ghost" onClick={() => { setBackup(!backup); setCode(''); setErr(''); }}>{backup ? 'Use the app code' : 'Lost phone? Use a backup code'}</button></p>
    <p className="muted" style={{ fontSize: '.85rem' }}>One Admin closes after 30 minutes without use.</p>
    {err && <div className="err">{err}</div>}</form></div>;
}

function Shell({ children }: { children: ReactNode }) {
  const path = usePathname(); const { email } = useAdmin();
  // phones: tables become cards (the business app's CSS: .content table[data-rt] + each cell's column name)
  useEffect(() => {
    const label = () => { for (const t of document.querySelectorAll<HTMLTableElement>('.adm-main table')) {
      const hs = [...t.querySelectorAll('thead th')].map((th) => th.textContent?.trim() ?? ''); if (!hs.length) continue;
      t.setAttribute('data-rt', '');
      for (const tr of t.querySelectorAll('tbody tr')) [...tr.children].forEach((td, i) => { if (!td.hasAttribute('data-label')) td.setAttribute('data-label', hs[i] ?? ''); });
    } };
    label();
    const mo = new MutationObserver(label); const el = document.querySelector('.adm-main');
    if (el) mo.observe(el, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [path]);
  async function logout() { await adminApi('/v1/admin/logout', { method: 'POST' }).catch(() => {}); clearAdminSession(); window.location.href = '/app'; }
  return <div className="adm"><div className="adm-top"><b>One Admin</b>
    <nav className="adm-nav">{NAV.map((n) => <Link key={n.href} href={n.href} className={(n.href === '/admin' ? path === '/admin' || path.startsWith('/admin/businesses') : path.startsWith(n.href)) ? 'on' : ''}>{n.icon} {n.label}</Link>)}</nav>
    <span className="sp" /><span className="who muted" style={{ color: '#9ca3af', fontSize: '.85rem' }}>{email}</span><button onClick={logout}>Close</button></div>
    <main className="adm-main content">{children}</main></div>;
}

export function AdminFrame({ children }: { children: ReactNode }) {
  return <><style dangerouslySetInnerHTML={{ __html: css }} /><Gate><Shell>{children}</Shell></Gate></>;
}
