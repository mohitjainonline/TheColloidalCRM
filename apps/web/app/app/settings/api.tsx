'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, errText } from '../../../lib/api';
import { Field, Modal, day, useToast } from '../../ui';

/**
 * Settings → API (N9 One Public API + N9b External channel). Only people with integration.manage see this tab.
 * A key is shown ONCE (One keeps only its hash); its signing secret too. Keys: scopes per module, a role as the most it
 * may do, the person whose records it sees, expiry, IP list, signature, rate; revoke / rotate; usage and the last calls.
 */
interface Key { id: string; name: string; prefix: string; scopes: string[]; roleId: string; roleName: string; actAsUserId: string; actAsName: string | null;
  expiresAt: string | null; ipAllow: string[] | null; requireSignature: boolean; ratePerMin: number; createdAt: string; lastUsedAt: string | null; lastIp: string | null;
  useCount: number; revokedAt: string | null }
interface Role { id: string; name: string }
interface Member { id: string; name: string | null; email: string | null; employeeCode: string | null; status: string }
interface Channel { id: string; name: string; kind: string; webhookUrl: string | null; newContactLead: boolean; enabled: boolean; createdAt: string }
interface Shown { title: string; key?: string; signingSecret?: string; webhookSecret?: string }

const roleLabel = (n: string) => n.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const MODULE_LABEL: Record<string, string> = { customers: 'Customers', products: 'Products', prices: 'Prices', stock: 'Stock', orders: 'Orders', invoices: 'Invoices',
  payments: 'Payments', leads: 'Leads', helpdesk: 'Helpdesk tickets', channel: 'External channel (chats)' };
const DOCS = 'https://one.thecolloidal.com/developers';

function Secret({ label, value }: { label: string; value: string }) {
  const toast = useToast();
  return (<div style={{ margin: '8px 0' }}><b>{label}</b>
    <div style={{ wordBreak: 'break-all', fontFamily: 'monospace', fontSize: '.85rem', background: 'var(--soft, #f4f4f5)', padding: 8, borderRadius: 8, margin: '4px 0' }}>{value}</div>
    <button type="button" className="ghost small" onClick={() => { navigator.clipboard?.writeText(value).then(() => toast('Copied'), () => {}); }}>Copy</button></div>);
}

function ShownOnce({ s, onClose }: { s: Shown; onClose: () => void }) {
  return (<Modal title={s.title} onClose={onClose} footer={<button className="primary" onClick={onClose}>I have saved it</button>}>
    <div className="notice">Copy this now. One does not keep it and cannot show it again.</div>
    {s.key && <Secret label="API key" value={s.key} />}
    {s.signingSecret && <Secret label="Signing secret (for HMAC signatures)" value={s.signingSecret} />}
    {s.webhookSecret && <Secret label="Webhook secret (check One's signature on replies)" value={s.webhookSecret} />}
  </Modal>);
}

function NewKey({ scopes, onDone, onClose }: { scopes: string[]; onDone: (r: { key: string; signingSecret: string }) => void; onClose: () => void }) {
  const toast = useToast();
  const [roles, setRoles] = useState<Role[]>([]);
  const [people, setPeople] = useState<Member[]>([]);
  const [f, setF] = useState({ name: '', roleId: '', actAsUserId: '', expiresAt: '', ip: '', requireSignature: false, ratePerMin: 60 });
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  useEffect(() => {
    api('/v1/roles').then((r) => { const l: Role[] = r.roles ?? r.data ?? []; setRoles(l); setF((x) => ({ ...x, roleId: l.find((y) => y.name === 'read_only')?.id ?? l[0]?.id ?? '' })); }).catch(() => {});
    api('/v1/team').then((r) => setPeople((r.members ?? []).filter((m: Member) => m.status === 'active'))).catch(() => {});
  }, []);
  const modules = [...new Set(scopes.map((s) => s.split(':')[0]!))];
  const toggle = (s: string) => setPicked((p) => (p.includes(s) ? p.filter((x) => x !== s) : [...p, s]));
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr(''); setBusy(true);
    try {
      const ipAllow = f.ip.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
      onDone(await api('/v1/api-keys', { body: { name: f.name, scopes: picked, roleId: f.roleId, ...(f.actAsUserId ? { actAsUserId: f.actAsUserId } : {}),
        expiresAt: f.expiresAt ? new Date(`${f.expiresAt}T23:59:59`).toISOString() : null, ipAllow: ipAllow.length ? ipAllow : null, requireSignature: f.requireSignature, ratePerMin: Number(f.ratePerMin) || 60 } }));
    } catch (x) { setErr(errText(x)); toast(errText(x), true); } finally { setBusy(false); }
  };
  return (<Modal title="New API key" wide onClose={onClose}>
    <form onSubmit={submit}>
      <Field label="Name" hint="Where it is used, e.g. 'Website order form' or 'Our WhatsApp tool'"><input required maxLength={80} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
      <Field label="What it may use (scopes)">
        <table><tbody>{modules.map((m) => <tr key={m}><td>{MODULE_LABEL[m] ?? m}</td>
          {['read', 'write'].map((op) => { const s = `${m}:${op}`; return <td key={op}>{scopes.includes(s)
            ? <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontWeight: 400 }}><input type="checkbox" style={{ width: 'auto' }} checked={picked.includes(s)} onChange={() => toggle(s)} />{op === 'read' ? 'Read' : 'Write'}</label> : null}</td>; })}</tr>)}</tbody></table>
      </Field>
      <div className="row">
        <Field label="Role (the most this key may do)"><select value={f.roleId} onChange={(e) => setF({ ...f, roleId: e.target.value })}>{roles.map((r) => <option key={r.id} value={r.id}>{roleLabel(r.name)}</option>)}</select></Field>
        <Field label="Acts as (whose records it sees)"><select value={f.actAsUserId} onChange={(e) => setF({ ...f, actAsUserId: e.target.value })}>
          <option value="">Me</option>{people.map((p) => <option key={p.id} value={p.id}>{p.name ?? p.email ?? p.employeeCode}</option>)}</select></Field>
      </div>
      <div className="row">
        <Field label="Expires on (empty = never)"><input type="date" value={f.expiresAt} onChange={(e) => setF({ ...f, expiresAt: e.target.value })} /></Field>
        <Field label="Calls a minute"><input type="number" min={1} max={6000} value={f.ratePerMin} onChange={(e) => setF({ ...f, ratePerMin: Number(e.target.value) })} /></Field>
      </div>
      <Field label="Only from these IP addresses (empty = any)" hint="Your server's public addresses, separated by commas"><input value={f.ip} placeholder="203.0.113.10, 203.0.113.11" onChange={(e) => setF({ ...f, ip: e.target.value })} /></Field>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontWeight: 400, margin: '8px 0' }}><input type="checkbox" style={{ width: 'auto' }} checked={f.requireSignature} onChange={(e) => setF({ ...f, requireSignature: e.target.checked })} />
        Every call must be signed (HMAC with the signing secret, timestamp, no replays)</label>
      {err && <div className="err">{err}</div>}
      <button className="primary" disabled={busy || !picked.length || !f.name}>{busy ? 'Making…' : 'Make key'}</button>
    </form>
  </Modal>);
}

function Channels({ show }: { show: (s: Shown) => void }) {
  const toast = useToast();
  const [list, setList] = useState<Channel[] | null>(null);
  const [f, setF] = useState({ name: '', kind: 'whatsapp', webhookUrl: '', newContactLead: false });
  const load = useCallback(() => { api('/v1/channels').then((r) => setList(r.data)).catch(() => setList([])); }, []);
  useEffect(load, [load]);
  const add = async (e: FormEvent) => {
    e.preventDefault();
    try { const r = await api('/v1/channels', { body: { name: f.name, kind: f.kind, webhookUrl: f.webhookUrl || null, newContactLead: f.newContactLead } }); show({ title: `Channel "${f.name}"`, webhookSecret: r.webhookSecret }); setF({ ...f, name: '', webhookUrl: '' }); load(); }
    catch (x) { toast(errText(x), true); }
  };
  const patch = async (c: Channel, body: Record<string, unknown>) => {
    try { const r = await api(`/v1/channels/${c.id}`, { method: 'PATCH', body }); if (r.webhookSecret) show({ title: `New webhook secret for "${c.name}"`, webhookSecret: r.webhookSecret }); load(); }
    catch (x) { toast(errText(x), true); }
  };
  return (<div className="panel">
    <h3 style={{ marginTop: 0 }}>External channel</h3>
    <p className="muted">Join your own messaging tool (another WhatsApp tool, Interakt, WATI, AiSensy, SMS, Telegram…) to One. The tool sends each message from a contact to One
      with an API key that has the <b>External channel</b> scope; the message shows in <a href="/app/channel">External chats</a>, is matched to the customer by phone, can open a lead, and starts your
      Workflows (&quot;A message comes&quot;) and Helpdesk rules. When your team or a workflow replies, One sends your tool a signed webhook to deliver it. One itself never connects to WhatsApp unofficially; the tool and its rules are yours.
      Step by step: <a href={`${DOCS}#external-channel`} target="_blank" rel="noreferrer">developer guide</a>.</p>
    {list && list.length > 0 && <table><thead><tr><th>Channel</th><th>Replies go to</th><th>New contact → lead</th><th></th></tr></thead><tbody>{list.map((c) => <tr key={c.id}>
      <td><b>{c.name}</b> <span className="muted">({c.kind})</span>{!c.enabled && <span className="badge warn" style={{ marginLeft: 6 }}>Off</span>}<div className="muted" style={{ fontSize: '.8rem' }}>channelId: {c.id}</div></td>
      <td style={{ wordBreak: 'break-all' }}>{c.webhookUrl ?? <span className="muted">not set (replies cannot be sent)</span>}</td>
      <td><input type="checkbox" style={{ width: 'auto' }} checked={c.newContactLead} onChange={(e) => patch(c, { newContactLead: e.target.checked })} /></td>
      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
        <button className="ghost small" onClick={() => { const u = window.prompt('Webhook URL (https) where One sends replies', c.webhookUrl ?? ''); if (u !== null) patch(c, { webhookUrl: u || null }); }}>URL</button>
        <button className="ghost small" onClick={() => { if (window.confirm('Make a new webhook secret? The old one stops at once.')) patch(c, { newSecret: true }); }}>New secret</button>
        <button className="ghost small" onClick={() => patch(c, { enabled: !c.enabled })}>{c.enabled ? 'Switch off' : 'Switch on'}</button></td></tr>)}</tbody></table>}
    <form onSubmit={add} style={{ marginTop: 12 }}>
      <div className="row">
        <Field label="Name"><input required maxLength={60} value={f.name} placeholder="Our WhatsApp tool" onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Kind"><select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}><option value="whatsapp">WhatsApp tool</option><option value="sms">SMS</option><option value="telegram">Telegram</option><option value="other">Other</option></select></Field>
      </div>
      <Field label="Webhook URL for replies (https, can be added later)"><input value={f.webhookUrl} placeholder="https://your-tool.example.com/one/send" onChange={(e) => setF({ ...f, webhookUrl: e.target.value })} /></Field>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontWeight: 400, margin: '8px 0' }}><input type="checkbox" style={{ width: 'auto' }} checked={f.newContactLead} onChange={(e) => setF({ ...f, newContactLead: e.target.checked })} />
        A message from an unknown number makes a lead (needs the Leads app)</label>
      <button className="primary small">Add channel</button>
    </form>
  </div>);
}

export function ApiPanel() {
  const toast = useToast();
  const [keys, setKeys] = useState<Key[] | null>(null);
  const [scopes, setScopes] = useState<string[]>([]);
  const [usage, setUsage] = useState<{ daily: { day: string; keyName: string | null; route: string; calls: number; errors: number; avgMs: number }[]; recent: { at: string; keyName: string | null; ip: string; method: string; route: string; status: number; ms: number }[] } | null>(null);
  const [adding, setAdding] = useState(false);
  const [shown, setShown] = useState<Shown | null>(null);
  const load = useCallback(() => { api('/v1/api-keys').then((r) => { setKeys(r.data); setScopes(r.scopes); }).catch((e) => toast(errText(e), true)); }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(load, [load]);
  const act = async (k: Key, what: 'revoke' | 'rotate') => {
    if (!window.confirm(what === 'revoke' ? `Stop the key "${k.name}" now? Anything using it stops working.` : `Make a new key for "${k.name}"? The old one stops at once.`)) return;
    try { const r = await api(`/v1/api-keys/${k.id}/${what}`, { method: 'POST' }); if (what === 'rotate') setShown({ title: `New key for "${k.name}"`, key: r.key, signingSecret: r.signingSecret }); load(); }
    catch (e) { toast(errText(e), true); }
  };
  return (<>
    <div className="panel">
      <h3 style={{ marginTop: 0 }}>API keys</h3>
      <p className="muted">Let your other systems (website, ERP, a mobile app, a messaging tool) read and add data in One, server to server: <code>https://one.thecolloidal.com/api/public/v1/…</code> with
        <code> Authorization: Bearer one_live_…</code>. A key can do only what its scopes and its role allow, and sees only the records of the person it acts as. <a href={DOCS} target="_blank" rel="noreferrer">Developer guide</a></p>
      {keys && keys.length > 0 && <table><thead><tr><th>Key</th><th>Scopes</th><th>Role / acts as</th><th>Used</th><th></th></tr></thead><tbody>{keys.map((k) => <tr key={k.id} style={k.revokedAt ? { opacity: 0.55 } : undefined}>
        <td><b>{k.name}</b><div className="muted" style={{ fontSize: '.8rem' }}><code>one_live_{k.prefix}_…</code></div>
          {k.revokedAt ? <span className="badge bad">Stopped {day(k.revokedAt)}</span> : k.expiresAt ? <span className="badge info">Until {day(k.expiresAt)}</span> : null}
          {k.requireSignature && <span className="badge info" style={{ marginLeft: 4 }}>Signed</span>}{k.ipAllow?.length ? <span className="badge info" style={{ marginLeft: 4 }}>{k.ipAllow.length} IP</span> : null}</td>
        <td style={{ fontSize: '.85rem' }}>{k.scopes.join(', ')}</td>
        <td>{roleLabel(k.roleName)}<div className="muted">{k.actAsName ?? '—'}</div></td>
        <td>{k.useCount} calls<div className="muted">{k.lastUsedAt ? `${day(k.lastUsedAt)} · ${k.lastIp ?? ''}` : 'never'}</div></td>
        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{!k.revokedAt && <><button className="ghost small" onClick={() => act(k, 'rotate')}>Rotate</button><button className="ghost small" onClick={() => act(k, 'revoke')}>Revoke</button></>}</td>
      </tr>)}</tbody></table>}
      {keys && !keys.length && <p className="muted">No keys yet.</p>}
      <div className="row" style={{ marginTop: 10 }}>
        <button className="primary small" onClick={() => setAdding(true)}>New API key</button>
        <button className="ghost small" onClick={() => api('/v1/api-keys/usage').then(setUsage).catch((e) => toast(errText(e), true))}>Show usage and last calls</button>
      </div>
    </div>
    {usage && <div className="panel">
      <h3 style={{ marginTop: 0 }}>Usage (30 days) and the last 100 calls</h3>
      <p className="muted">Only the method, the route, the status and the address are kept (never what was sent). The calls are kept 7 days; the daily totals 90 days.</p>
      <table><thead><tr><th>Day</th><th>Key</th><th>Route</th><th>Calls</th><th>Errors</th><th>Avg ms</th></tr></thead><tbody>{usage.daily.slice(0, 60).map((d, i) => <tr key={i}>
        <td>{day(d.day)}</td><td>{d.keyName ?? '—'}</td><td><code>{d.route}</code></td><td>{d.calls}</td><td>{d.errors}</td><td>{d.avgMs}</td></tr>)}</tbody></table>
      <table style={{ marginTop: 12 }}><thead><tr><th>When</th><th>Key</th><th>Call</th><th>Status</th><th>IP</th><th>ms</th></tr></thead><tbody>{usage.recent.map((c, i) => <tr key={i}>
        <td>{new Date(c.at).toLocaleString('en-IN')}</td><td>{c.keyName ?? '—'}</td><td><code>{c.method} {c.route}</code></td>
        <td><span className={`badge ${c.status < 300 ? 'ok' : c.status < 500 ? 'warn' : 'bad'}`}>{c.status}</span></td><td>{c.ip}</td><td>{c.ms}</td></tr>)}</tbody></table>
    </div>}
    <Channels show={setShown} />
    {adding && <NewKey scopes={scopes} onClose={() => setAdding(false)} onDone={(r) => { setAdding(false); setShown({ title: 'Your new API key', key: r.key, signingSecret: r.signingSecret }); load(); }} />}
    {shown && <ShownOnce s={shown} onClose={() => setShown(null)} />}
  </>);
}
