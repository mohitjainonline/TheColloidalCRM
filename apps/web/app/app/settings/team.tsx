'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, errText } from '../../../lib/api';
import { Field, Modal, day, useToast } from '../../ui';
import { PersonHierarchy, RoleVisibility, type ScopeKey, type Team, type VisCatalog, type VisSetting } from './hierarchy';

/**
 * Settings → Team and Roles (N1). Only people with team.manage see these tabs; a lone owner never needs them.
 * One email or employee code = one person = this business only. Removing someone makes them inactive (history kept).
 */
interface Role { id: string; name: string; isSystem: boolean; ecodeAllowed: boolean; assignable: boolean }
interface Member { id: string; name: string | null; email: string | null; employeeCode: string | null; loginMethod: 'email' | 'ecode'; status: 'active' | 'invited' | 'inactive';
  role: { id: string; name: string; isSystem: boolean }; isOwner: boolean; pinSet: boolean; locked: boolean; lastLoginAt: string | null;
  reportsTo: string | null; teams: string[]; visibility: VisSetting | null }
interface Link { url: string; purpose: 'accept' | 'set_pin'; expiresAt: string }
/** a radio button and its words on one line (the global input style is full width) */
const CHOICE = { display: 'flex', alignItems: 'center', gap: 8, margin: '4px 0', fontWeight: 400 } as const;
const RADIO = { width: 'auto', margin: 0, flex: 'none' } as const;
const roleLabel = (n: string) => n.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const STATUS: Record<Member['status'], [string, string]> = { active: ['Active', 'ok'], invited: ['Invite sent', 'info'], inactive: ['Inactive', 'warn'] };

/** The link for the member: copy it or send it on WhatsApp (an email is sent too when email sending is set up). */
function LinkBox({ link, who }: { link: Link; who: string }) {
  const toast = useToast();
  const text = link.purpose === 'set_pin'
    ? `${who}, One par apna PIN rakhne ke liye ye link kholein: ${link.url}`
    : `${who}, aapko hamare business ki team me One par joda gaya hai. Join karne ke liye ye link kholein: ${link.url}`;
  return (<div className="notice" style={{ marginTop: 10 }}>
    <b>{link.purpose === 'set_pin' ? 'PIN set-up link' : 'Invite link'}</b> (works once, until {day(link.expiresAt)})
    <div style={{ wordBreak: 'break-all', fontSize: '.85rem', margin: '6px 0' }}>{link.url}</div>
    <div className="row">
      <button type="button" className="ghost small" onClick={() => { navigator.clipboard?.writeText(link.url).then(() => toast('Link copied'), () => {}); }}>Copy link</button>
      <a className="ghost small" style={{ textDecoration: 'none', padding: '6px 12px', borderRadius: 9, border: '1px solid var(--line)' }} href={`https://wa.me/?text=${encodeURIComponent(text)}`} target="_blank" rel="noreferrer">Send on WhatsApp</a>
    </div></div>);
}

export function TeamPanel() {
  const toast = useToast();
  const [data, setData] = useState<{ members: Member[]; roles: Role[]; shortCode: string | null; teams: Team[]; visibility: VisCatalog } | null>(null);
  const [roleVis, setRoleVis] = useState<Record<string, Record<string, ScopeKey>>>({});
  const [adding, setAdding] = useState(false);
  const [existing, setExisting] = useState(false);
  const [edit, setEdit] = useState<Member | null>(null);
  const [link, setLink] = useState<{ link: Link; who: string } | null>(null);
  const [activity, setActivity] = useState<any[] | null>(null);
  const load = useCallback(() => {
    api('/v1/team').then(setData).catch((e) => toast(errText(e), true));
    api('/v1/roles').then((r) => setRoleVis(Object.fromEntries(r.roles.map((x: { id: string; visibility?: { scopes: Record<string, ScopeKey> } }) => [x.id, x.visibility?.scopes ?? {}])))).catch(() => {});
  }, [toast]);
  useEffect(() => { load(); }, [load]);
  const act = async (fn: () => Promise<any>, ok: string) => {
    try { const r = await fn(); toast(ok); load(); if (r?.link) setLink({ link: r.link, who: r.member?.name ?? 'Namaste' }); return r; } catch (x) { toast(errText(x), true); }
  };
  if (!data) return <p className="muted">Loading…</p>;
  const assignable = data.roles.filter((r) => r.assignable);
  const byId = new Map(data.members.map((x) => [x.id, x]));
  const hasHierarchy = data.members.some((x) => x.reportsTo) || data.teams.length > 0;
  return (<>
    <div className="card">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div><h2 style={{ margin: 0 }}>Team</h2><p className="muted" style={{ margin: '4px 0 0' }}>People who work in this business. Someone can also work in your other businesses, with a different role in each.</p></div>
        <div className="row"><button className="ghost" onClick={() => setExisting(true)}>Add from my other businesses</button><button className="primary" onClick={() => setAdding(true)}>Add member</button></div>
      </div>
      {link && <LinkBox link={link.link} who={link.who} />}
      <div className="tablewrap" style={{ marginTop: 12 }}><table data-rt="">
        <thead><tr><th>Name</th><th>Sign-in</th><th>Role</th>{hasHierarchy && <th>Reports to</th>}<th>Status</th><th>Last sign-in</th><th></th></tr></thead>
        <tbody>{data.members.map((m) => <tr key={m.id}>
          <td data-label="Name"><b>{m.name ?? '—'}</b>{m.isOwner && <span className="badge" style={{ marginLeft: 6 }}>Owner</span>}</td>
          <td data-label="Sign-in">{m.loginMethod === 'ecode' ? <span>{m.employeeCode} <span className="muted">(PIN{m.pinSet ? '' : ' not set'}{m.locked ? ', locked' : ''})</span></span> : m.email}</td>
          <td data-label="Role">{roleLabel(m.role.name)}</td>
          {hasHierarchy && <td data-label="Reports to">{m.reportsTo ? (byId.get(m.reportsTo)?.name ?? byId.get(m.reportsTo)?.employeeCode ?? '—') : '—'}</td>}
          <td data-label="Status"><span className={`badge ${STATUS[m.status][1]}`}>{STATUS[m.status][0]}</span></td>
          <td data-label="Last sign-in">{m.lastLoginAt ? day(m.lastLoginAt) : '—'}</td>
          <td data-label="">{!m.isOwner && <button className="ghost small" onClick={() => setEdit(m)}>Manage</button>}</td>
        </tr>)}</tbody></table></div>
      <p className="muted" style={{ fontSize: '.85rem' }}>Employee codes start with your business code <b>{data.shortCode}</b>. Staff who sign in with a code need no email or phone.</p>
      <button className="ghost small" onClick={() => api('/v1/team/activity').then((r) => setActivity(r.data)).catch((e) => toast(errText(e), true))}>Show team activity</button>
      {activity && <div className="tablewrap" style={{ marginTop: 10 }}><table data-rt=""><thead><tr><th>When</th><th>Who</th><th>What</th></tr></thead><tbody>
        {activity.map((a) => <tr key={a.id}><td data-label="When">{new Date(a.at).toLocaleString('en-IN')}</td><td data-label="Who">{a.by_name ?? a.by_login ?? '—'}</td>
          <td data-label="What">{a.action.replace(/^(team|role)\./, '').replace(/_/g, ' ')}{a.target_name ? `: ${a.target_name}` : a.role_name ? `: ${roleLabel(a.role_name)}` : a.data?.name ? `: ${a.data.name}` : ''}{a.data?.to && typeof a.data.to === 'string' ? ` → ${roleLabel(a.data.to)}` : ''}</td></tr>)}
      </tbody></table></div>}
    </div>
    {adding && <AddMember roles={assignable} onClose={() => setAdding(false)} onDone={(r) => { setAdding(false); load(); if (r.link) setLink({ link: r.link, who: r.member.name ?? 'Namaste' }); toast(r.member.employeeCode ? `Added. Employee code: ${r.member.employeeCode}` : 'Invite ready. Send the link to the member.'); }} />}
    {existing && <AddExisting roles={assignable} onClose={() => setExisting(false)} onDone={(r) => { setExisting(false); load(); if (r.link) setLink({ link: r.link, who: r.member.name ?? 'Namaste' }); toast(`${r.member.name ?? 'Member'} added to this business`); }} />}
    {edit && <EditMember m={edit} roles={assignable} onClose={() => setEdit(null)} act={async (fn, ok) => { const r = await act(fn, ok); if (r !== undefined) setEdit(null); }}
      hierarchy={<PersonHierarchy m={edit} people={data.members} teams={data.teams} cat={data.visibility} roleScopes={roleVis[edit.role.id]} onSaved={() => { setEdit(null); load(); }} />} />}
  </>);
}

function AddMember({ roles, onClose, onDone }: { roles: Role[]; onClose: () => void; onDone: (r: { member: Member; link: Link | null }) => void }) {
  const [f, setF] = useState({ name: '', roleId: roles.find((r) => r.name === 'salesperson')?.id ?? roles[0]?.id ?? '', method: 'email' as 'email' | 'ecode', email: '', pin: '', pinBy: 'owner' as 'owner' | 'staff' });
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const role = roles.find((r) => r.id === f.roleId);
  const method = role && !role.ecodeAllowed ? 'email' : f.method;
  async function save(e: FormEvent) {
    e.preventDefault(); setErr(''); setBusy(true);
    try { onDone(await api('/v1/team', { body: { name: f.name, roleId: f.roleId, method, ...(method === 'email' ? { email: f.email } : f.pinBy === 'owner' ? { pin: f.pin } : {}) } })); }
    catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  return (<Modal title="Add a team member" onClose={onClose} footer={<><button className="ghost" onClick={onClose}>Cancel</button><button className="primary" form="add-member" disabled={busy}>{busy ? 'Adding…' : 'Add'}</button></>}>
    <form id="add-member" onSubmit={save}>
      <Field label="Name"><input required maxLength={120} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
      <Field label="Role" hint="What they can see and do. Make your own roles in the Roles tab."><select value={f.roleId} onChange={(e) => setF({ ...f, roleId: e.target.value })}>{roles.map((r) => <option key={r.id} value={r.id}>{roleLabel(r.name)}</option>)}</select></Field>
      <Field label="How they sign in">
        <label style={CHOICE}><input type="radio" style={RADIO} checked={method === 'email'} onChange={() => setF({ ...f, method: 'email' })} /> Email (password or Google)</label>
        <label style={{ ...CHOICE, opacity: role?.ecodeAllowed ? 1 : .5 }}><input type="radio" style={RADIO} disabled={!role?.ecodeAllowed} checked={method === 'ecode'} onChange={() => setF({ ...f, method: 'ecode' })} /> Employee code + PIN (no email needed)</label>
        {!role?.ecodeAllowed && <div className="muted" style={{ fontSize: '.85rem' }}>Admins and people who manage the team always sign in with email.</div>}
      </Field>
      {method === 'email'
        ? <Field label="Their email" hint="We make an invite link for them. A business owner's email cannot join a team; ask for another email then."><input type="email" required autoComplete="off" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
        : <>
          <Field label="PIN">
            <label style={CHOICE}><input type="radio" style={RADIO} checked={f.pinBy === 'owner'} onChange={() => setF({ ...f, pinBy: 'owner' })} /> I set the PIN now and tell them</label>
            <label style={CHOICE}><input type="radio" style={RADIO} checked={f.pinBy === 'staff'} onChange={() => setF({ ...f, pinBy: 'staff' })} /> They choose it (we make a link for them)</label>
          </Field>
          {f.pinBy === 'owner' && <Field label="PIN (4 to 6 digits)"><input required type="password" inputMode="numeric" pattern="[0-9]{4,6}" maxLength={6} autoComplete="new-password" value={f.pin} onChange={(e) => setF({ ...f, pin: e.target.value })} /></Field>}
          <p className="muted" style={{ fontSize: '.85rem' }}>One makes their employee code (like SHA-07) when you press Add.</p>
        </>}
      {err && <div className="err">{err}</div>}
    </form></Modal>);
}

/**
 * A person already in the team of one of YOUR other businesses joins this one directly (no invite: same owner).
 * The owner picks from the list; others type the person's email or employee code. Another owner's staff cannot be added.
 */
function AddExisting({ roles, onClose, onDone }: { roles: Role[]; onClose: () => void; onDone: (r: { member: Member; link: Link | null }) => void }) {
  const [cands, setCands] = useState<{ id: string; name: string | null; email: string | null; employeeCode: string | null }[] | null>(null);
  const [who, setWho] = useState(''); const [typed, setTyped] = useState('');
  const [roleId, setRoleId] = useState(roles.find((r) => r.name === 'salesperson')?.id ?? roles[0]?.id ?? '');
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => { api('/v1/team/candidates').then((r) => { setCands(r.data); setWho(r.data[0]?.id ?? ''); }).catch(() => setCands(null)); }, []);
  async function save(e: FormEvent) {
    e.preventDefault(); setErr(''); setBusy(true);
    const t = typed.trim();
    try { onDone(await api('/v1/team/existing', { body: { roleId, ...(cands && who ? { userId: who } : t.includes('@') ? { email: t } : { employeeCode: t }) } })); }
    catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  return (<Modal title="Add from my other businesses" onClose={onClose} footer={<><button className="ghost" onClick={onClose}>Cancel</button><button className="primary" form="add-existing" disabled={busy || (cands ? !who : !typed.trim())}>{busy ? 'Adding…' : 'Add'}</button></>}>
    <form id="add-existing" onSubmit={save}>
      <p className="muted" style={{ marginTop: 0 }}>Someone who already works in another of your businesses. They join here at once, with the same sign-in, and a role just for this business.</p>
      {cands ? (cands.length
        ? <Field label="Person"><select value={who} onChange={(e) => setWho(e.target.value)}>{cands.map((c) => <option key={c.id} value={c.id}>{c.name ?? '—'} · {c.employeeCode ?? c.email}</option>)}</select></Field>
        : <p>Everyone from your other businesses is already in this team.</p>)
        : <Field label="Their email or employee code"><input required value={typed} onChange={(e) => setTyped(e.target.value)} autoCapitalize="none" /></Field>}
      <Field label="Role in this business"><select value={roleId} onChange={(e) => setRoleId(e.target.value)}>{roles.map((r) => <option key={r.id} value={r.id}>{roleLabel(r.name)}</option>)}</select></Field>
      {err && <div className="err">{err}</div>}
    </form></Modal>);
}

function EditMember({ m, roles, onClose, act, hierarchy }: { m: Member; roles: Role[]; onClose: () => void; act: (fn: () => Promise<any>, ok: string) => Promise<void>; hierarchy?: React.ReactNode }) {
  const [roleId, setRoleId] = useState(m.role.id);
  const [email, setEmail] = useState(''); const [pin, setPin] = useState('');
  const role = roles.find((r) => r.id === roleId);
  return (<Modal title={m.name ?? 'Team member'} onClose={onClose} footer={<button className="ghost" onClick={onClose}>Close</button>}>
    <p className="muted" style={{ marginTop: 0 }}>{m.loginMethod === 'ecode' ? `Signs in with code ${m.employeeCode}` : `Signs in with ${m.email}`} · {STATUS[m.status][0]}</p>
    <Field label="Role"><div className="row"><select value={roleId} onChange={(e) => setRoleId(e.target.value)}>{roles.map((r) => <option key={r.id} value={r.id}>{roleLabel(r.name)}</option>)}</select>
      <button className="primary small" disabled={roleId === m.role.id} onClick={() => act(() => api(`/v1/team/${m.id}`, { method: 'PATCH', body: { roleId } }), 'Role changed. It applies within 15 minutes.')}>Save role</button></div></Field>
    {m.status !== 'inactive' && <Field label="How they sign in">
      {m.loginMethod === 'email'
        ? (role?.ecodeAllowed ? <button className="ghost small" onClick={() => confirm('Switch to employee code + PIN? They will be signed out.') && act(() => api(`/v1/team/${m.id}`, { method: 'PATCH', body: { method: 'ecode' } }), 'Now signs in with an employee code')}>Switch to employee code + PIN</button>
          : <span className="muted">Admins and people who manage the team always sign in with email.</span>)
        : <div className="row">{!m.email && <input type="email" placeholder="Their email" value={email} onChange={(e) => setEmail(e.target.value)} />}
          <button className="ghost small" onClick={() => act(() => api(`/v1/team/${m.id}`, { method: 'PATCH', body: { method: 'email', ...(m.email ? {} : { email }) } }), 'Now signs in with email')}>Switch to email</button></div>}
    </Field>}
    {m.loginMethod === 'ecode' && m.status !== 'inactive' && <Field label="PIN" hint={m.locked ? 'Locked after 5 wrong PINs. A new PIN unlocks it.' : undefined}><div className="row">
      <input type="password" inputMode="numeric" maxLength={6} placeholder="New PIN" value={pin} onChange={(e) => setPin(e.target.value)} style={{ width: 120 }} />
      <button className="ghost small" disabled={!/^\d{4,6}$/.test(pin)} onClick={() => act(() => api(`/v1/team/${m.id}/pin`, { body: { pin } }), 'PIN changed')}>Set PIN</button>
      <button className="ghost small" onClick={() => act(() => api(`/v1/team/${m.id}/pin`, { body: {} }), 'Link ready: they choose a new PIN')}>Let them choose (link)</button></div></Field>}
    {m.status === 'invited' && <p><button className="ghost small" onClick={() => act(() => api(`/v1/team/${m.id}/link`, { body: {} }), 'New invite link ready')}>Make a new invite link</button></p>}
    {hierarchy}
    <div className="notice" style={{ marginTop: 12 }}>
      {m.status === 'inactive'
        ? <><b>Inactive.</b> They cannot sign in. Their work stays under their name. <button className="primary small" onClick={() => act(() => api(`/v1/team/${m.id}/activate`, { body: {} }), 'Active again, with the same role')}>Make active</button></>
        : <><b>Remove from the team?</b> They are signed out at once and cannot sign in. Nothing they did is deleted, and you can make them active again later. Their email / code stays with your business.
          <div style={{ marginTop: 8 }}><button className="danger small" onClick={() => confirm(`Make ${m.name ?? 'this member'} inactive?`) && act(() => api(`/v1/team/${m.id}/deactivate`, { body: {} }), 'Made inactive. Signed out everywhere.')}>Make inactive</button></div></>}
    </div>
  </Modal>);
}

// ---------------------------------------------------------------- Roles
interface RoleRow { id: string; name: string; isSystem: boolean; permissions: string[]; members: number; editable: boolean;
  visibility: { scopes: Record<string, ScopeKey>; switches: Record<string, boolean>; custom: boolean }; visibilityEditable: boolean }
interface Group { group: string; app: string | null; items: { key: string; label: string }[] }
export function RolesPanel() {
  const toast = useToast();
  const [data, setData] = useState<{ roles: RoleRow[]; catalog: Group[]; visibilityCatalog: VisCatalog } | null>(null);
  const [open, setOpen] = useState<RoleRow | 'new' | null>(null);
  const load = useCallback(() => { api('/v1/roles').then(setData).catch((e) => toast(errText(e), true)); }, [toast]);
  useEffect(() => { load(); }, [load]);
  if (!data) return <p className="muted">Loading…</p>;
  return (<div className="card">
    <div className="row" style={{ justifyContent: 'space-between' }}>
      <div><h2 style={{ margin: 0 }}>Roles</h2><p className="muted" style={{ margin: '4px 0 0' }}>A role is what someone can see and do. The ready-made roles are fixed; make your own for anything else.</p></div>
      <button className="primary" onClick={() => setOpen('new')}>New role</button>
    </div>
    <div className="tablewrap" style={{ marginTop: 12 }}><table data-rt=""><thead><tr><th>Role</th><th>Kind</th><th>Customers they see</th><th>People</th><th></th></tr></thead><tbody>
      {data.roles.map((r) => <tr key={r.id}><td data-label="Role"><b>{roleLabel(r.name)}</b></td><td data-label="Kind">{r.isSystem ? 'Ready-made' : 'Your own'}</td>
        <td data-label="Customers they see">{r.visibility?.scopes.customers ? SCOPE_LABEL[r.visibility.scopes.customers] : '—'}</td><td data-label="People">{r.members}</td>
        <td data-label=""><button className="ghost small" onClick={() => setOpen(r)}>{r.editable ? 'Edit' : 'View'}</button></td></tr>)}
    </tbody></table></div>
    {open && <RoleEditor role={open === 'new' ? null : open} catalog={data.catalog} vcat={data.visibilityCatalog} onClose={() => setOpen(null)} onDone={(msg) => { setOpen(null); toast(msg); load(); }} />}
  </div>);
}

const SCOPE_LABEL: Record<ScopeKey, string> = { own: 'Only their own', team: 'Their team(s)', chain: 'Everyone below them', all: 'Everyone' };
function RoleEditor({ role, catalog, vcat, onClose, onDone }: { role: RoleRow | null; catalog: Group[]; vcat: VisCatalog; onClose: () => void; onDone: (msg: string) => void }) {
  const [vis, setVis] = useState<{ scopes: Record<string, ScopeKey>; switches: Record<string, boolean> }>({ scopes: { ...(role?.visibility?.scopes ?? {}) }, switches: { ...(role?.visibility?.switches ?? {}) } });
  const [name, setName] = useState(role ? (role.isSystem ? `${roleLabel(role.name)} (copy)` : role.name) : '');
  const [perms, setPerms] = useState<Set<string>>(new Set(role?.permissions.filter((p) => p !== '*') ?? []));
  const [err, setErr] = useState('');
  const fixed = !!role && !role.editable;
  const copy = !!role?.isSystem;
  const all = role?.permissions.includes('*');
  const toggle = (k: string) => { const n = new Set(perms); n.has(k) ? n.delete(k) : n.add(k); setPerms(n); };
  async function save() {
    setErr('');
    try {
      if (!role || copy) await api('/v1/roles', { body: { name, permissions: [...perms], visibility: vis } });
      else await api(`/v1/roles/${role.id}`, { method: 'PATCH', body: { name, permissions: [...perms], visibility: vis } });
      onDone(role && !copy ? 'Role saved. It applies to its people within 15 minutes.' : 'Role made');
    } catch (x) { setErr(errText(x)); }
  }
  /** A ready-made role: its permissions are fixed, its "Kya dikhe" is yours */
  async function saveVisibility() {
    setErr('');
    try { await api(`/v1/roles/${role!.id}`, { method: 'PATCH', body: { visibility: vis } }); onDone('Saved. It applies at once.'); } catch (x) { setErr(errText(x)); }
  }
  async function remove() {
    if (!role || !confirm(`Delete the role "${role.name}"?`)) return;
    try { await api(`/v1/roles/${role.id}`, { method: 'DELETE' }); onDone('Role deleted'); } catch (x) { setErr(errText(x)); }
  }
  return (<Modal wide title={role ? roleLabel(role.name) : 'New role'} onClose={onClose} footer={<>
    {role && !role.isSystem && role.editable && <button className="danger" onClick={remove}>Delete</button>}
    <button className="ghost" onClick={onClose}>Close</button>
    {copy && role?.visibilityEditable && <button className="ghost" onClick={saveVisibility}>Save "Kya dikhe"</button>}
    {(!fixed || copy) && !all && <button className="primary" disabled={name.trim().length < 2} onClick={save}>{copy ? 'Make a copy as my own role' : 'Save'}</button>}</>}>
    {all ? <p>The owner can do everything.</p> : <>
      {copy && <p className="muted" style={{ marginTop: 0 }}>A ready-made role's permissions cannot be changed (save a copy as your own role for that), but you can choose what it sees ("Kya dikhe").</p>}
      {(!fixed || copy) && <Field label="Role name"><input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></Field>}
      <RoleVisibility cat={vcat} value={vis} onChange={setVis} disabled={!!role && !role.visibilityEditable} />
      {catalog.map((g) => <fieldset key={g.group} style={{ border: '1px solid var(--line)', borderRadius: 10, margin: '0 0 10px', padding: '8px 12px' }}>
        <legend style={{ fontWeight: 600 }}>{g.group}{g.app ? ' (app)' : ''}</legend>
        {/* N1b: "see every customer" is chosen in "Kya dikhe" now (customer.all follows that choice) */}
        {g.items.filter((i) => !(i.key === 'customer.all' && vcat.modules.some((m) => m.key === 'customers'))).map((i) => <label key={i.key} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0', margin: 0, fontWeight: 400 }}>
          <input type="checkbox" style={{ width: 'auto', margin: 0, flex: 'none' }} disabled={fixed && !copy} checked={perms.has(i.key)} onChange={() => toggle(i.key)} /><span>{i.label}</span></label>)}
      </fieldset>)}
    </>}
    {err && <div className="err">{err}</div>}
  </Modal>);
}
