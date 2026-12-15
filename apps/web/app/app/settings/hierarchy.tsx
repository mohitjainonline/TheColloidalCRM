'use client';
import { useCallback, useEffect, useState } from 'react';
import { api, errText } from '../../../lib/api';
import { Field, Modal, useToast } from '../../ui';

/**
 * N1b: the team's hierarchy and "who sees what" (Kya dikhe), in the subscriber's hands. Settings → Teams, the "Kya dikhe"
 * part of a role, and a person's own reporting line / override (in Team → Manage). Only for people with team.manage.
 */
export type ScopeKey = 'own' | 'team' | 'chain' | 'all';
export const SCOPE_TEXT: Record<ScopeKey, string> = { own: 'Only their own', team: 'Their team(s)', chain: 'Everyone below them + their teams', all: 'Everyone' };
export interface VisCatalog { scopes: ScopeKey[]; modules: { key: string; label: string; app: string }[]; switches: { key: string; label: string; module: string | null }[] }
export interface VisSetting { scopes?: Record<string, ScopeKey>; switches?: Record<string, boolean>; teams?: string[] }
export interface Team { id: string; name: string; kind: 'product' | 'area' | 'other'; leadUserId: string | null; members: string[] }
export interface Person { id: string; name: string | null; email: string | null; employeeCode: string | null; isOwner: boolean; status: string; reportsTo?: string | null; teams?: string[]; visibility?: VisSetting | null }
const KIND: Record<Team['kind'], string> = { product: 'Product-wise', area: 'Area-wise', other: 'Other' };
const CHECK = { display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0', margin: 0, fontWeight: 400 } as const;
const BOX = { width: 'auto', margin: 0, flex: 'none' } as const;
const who = (p: Person | undefined) => (p ? p.name ?? p.employeeCode ?? p.email ?? '—' : '—');

/** The scope chooser for one module (role or person); "" = use the role's (only for a person). */
function ScopeSelect({ value, onChange, inherit, disabled }: { value: string; onChange: (v: string) => void; inherit?: string; disabled?: boolean }) {
  return (<select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
    {inherit !== undefined && <option value="">Same as their role ({inherit})</option>}
    {(Object.keys(SCOPE_TEXT) as ScopeKey[]).map((s) => <option key={s} value={s}>{SCOPE_TEXT[s]}</option>)}
  </select>);
}

/** A role's "Kya dikhe": one scope per module, and the switches. */
export function RoleVisibility({ cat, value, onChange, disabled }: { cat: VisCatalog; value: { scopes: Record<string, ScopeKey>; switches: Record<string, boolean> }; onChange: (v: { scopes: Record<string, ScopeKey>; switches: Record<string, boolean> }) => void; disabled?: boolean }) {
  const shown = new Set(cat.modules.map((m) => m.key));
  return (<fieldset style={{ border: '1px solid var(--line)', borderRadius: 10, margin: '0 0 10px', padding: '8px 12px' }}>
    <legend style={{ fontWeight: 600 }}>Kya dikhe (whose records they see)</legend>
    <p className="muted" style={{ marginTop: 0, fontSize: '.85rem' }}>"Their team" = the teams they are in or lead (Settings → Teams). "Everyone below them" = all who report to them, at any level.</p>
    {cat.modules.length === 0 && <p className="muted">Add the Customers app to choose this.</p>}
    {cat.modules.map((m) => <Field key={m.key} label={m.label}><ScopeSelect value={value.scopes[m.key] ?? 'own'} disabled={disabled} onChange={(v) => onChange({ ...value, scopes: { ...value.scopes, [m.key]: v as ScopeKey } })} /></Field>)}
    {cat.switches.filter((s) => !s.module || shown.has(s.module)).map((s) => <label key={s.key} style={CHECK}>
      <input type="checkbox" style={BOX} disabled={disabled} checked={!!value.switches[s.key]} onChange={(e) => onChange({ ...value, switches: { ...value.switches, [s.key]: e.target.checked } })} /><span>{s.label}</span></label>)}
  </fieldset>);
}

/** Reports to + this person's own "Kya dikhe" (overrides the role) — in Team → Manage. */
export function PersonHierarchy({ m, people, teams, cat, roleScopes, onSaved }: { m: Person; people: Person[]; teams: Team[]; cat: VisCatalog; roleScopes?: Record<string, ScopeKey>; onSaved: () => void }) {
  const toast = useToast();
  const [to, setTo] = useState(m.reportsTo ?? '');
  const [ov, setOv] = useState<VisSetting>(m.visibility ?? {});
  const [busy, setBusy] = useState(false);
  const save = async (body: unknown, ok: string) => {
    setBusy(true);
    try { await api(`/v1/team/${m.id}`, { method: 'PATCH', body }); toast(ok); onSaved(); } catch (x) { toast(errText(x), true); } finally { setBusy(false); }
  };
  const mine = teams.filter((t) => t.members.includes(m.id) || t.leadUserId === m.id);
  const others = people.filter((p) => p.id !== m.id && p.status !== 'inactive');
  const clean = (v: VisSetting): VisSetting | null => {
    const scopes = Object.fromEntries(Object.entries(v.scopes ?? {}).filter(([, s]) => s));
    const out: VisSetting = { ...(Object.keys(scopes).length ? { scopes: scopes as Record<string, ScopeKey> } : {}), ...(v.switches && Object.keys(v.switches).length ? { switches: v.switches } : {}), ...(v.teams?.length ? { teams: v.teams } : {}) };
    return Object.keys(out).length ? out : null;
  };
  return (<>
    <Field label="Reports to" hint="Their manager in this business (TL, AM, Manager…). Managers see the records of everyone below them when their role says so.">
      <div className="row"><select value={to} onChange={(e) => setTo(e.target.value)}><option value="">Nobody</option>{others.map((p) => <option key={p.id} value={p.id}>{who(p)}</option>)}</select>
        <button className="primary small" disabled={busy || to === (m.reportsTo ?? '')} onClick={() => save({ reportsTo: to || null }, 'Reporting line saved')}>Save</button></div>
    </Field>
    <p className="muted" style={{ fontSize: '.85rem', marginTop: 0 }}>Teams: {mine.length ? mine.map((t) => `${t.name}${t.leadUserId === m.id ? ' (lead)' : ''}`).join(', ') : 'none'} · change them in Settings → Teams.</p>
    <details>
      <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Kya dikhe, just for {who(m)}{m.visibility ? ' (own setting)' : ''}</summary>
      <p className="muted" style={{ fontSize: '.85rem' }}>Leave as "same as their role" unless this person needs something different.</p>
      {cat.modules.map((mod) => <Field key={mod.key} label={mod.label}>
        <ScopeSelect value={ov.scopes?.[mod.key] ?? ''} inherit={SCOPE_TEXT[roleScopes?.[mod.key] ?? 'own']} onChange={(v) => setOv({ ...ov, scopes: { ...(ov.scopes ?? {}), [mod.key]: v as ScopeKey } })} /></Field>)}
      {teams.length > 0 && <Field label="Also see these teams" hint="Extra teams for this person (when their scope is 'their team(s)' or wider).">
        {teams.map((t) => <label key={t.id} style={CHECK}><input type="checkbox" style={BOX} checked={!!ov.teams?.includes(t.id)}
          onChange={(e) => setOv({ ...ov, teams: e.target.checked ? [...(ov.teams ?? []), t.id] : (ov.teams ?? []).filter((x) => x !== t.id) })} /><span>{t.name}</span></label>)}</Field>}
      {cat.switches.map((s) => <Field key={s.key} label={s.label}><select value={ov.switches?.[s.key] === undefined ? '' : ov.switches[s.key] ? 'on' : 'off'} onChange={(e) => {
        const sw = { ...(ov.switches ?? {}) }; if (e.target.value === '') delete sw[s.key]; else sw[s.key] = e.target.value === 'on'; setOv({ ...ov, switches: sw }); }}>
        <option value="">Same as their role</option><option value="on">Yes</option><option value="off">No</option></select></Field>)}
      <div className="row"><button className="primary small" disabled={busy} onClick={() => save({ visibility: clean(ov) }, 'Saved. It applies at once.')}>Save</button>
        {m.visibility && <button className="ghost small" disabled={busy} onClick={() => { setOv({}); void save({ visibility: null }, 'Back to their role'); }}>Back to their role</button>}</div>
    </details>
  </>);
}

/** Settings → Teams: product-wise / area-wise teams, a team lead, members. */
export function TeamsPanel() {
  const toast = useToast();
  const [data, setData] = useState<{ teams: Team[]; members: Person[] } | null>(null);
  const [open, setOpen] = useState<Team | 'new' | null>(null);
  const load = useCallback(() => { api('/v1/team').then((r) => setData({ teams: r.teams, members: r.members })).catch((e) => toast(errText(e), true)); }, [toast]);
  useEffect(() => { load(); }, [load]);
  if (!data) return <p className="muted">Loading…</p>;
  const byId = new Map(data.members.map((p) => [p.id, p]));
  return (<div className="card">
    <div className="row" style={{ justifyContent: 'space-between' }}>
      <div><h2 style={{ margin: 0 }}>Teams</h2><p className="muted" style={{ margin: '4px 0 0' }}>Group people by product or area. A role set to "their team(s)" sees the records of everyone in the same team.</p></div>
      <button className="primary" onClick={() => setOpen('new')}>New team</button>
    </div>
    {data.teams.length === 0 ? <p className="muted">No teams yet.</p> : <div className="tablewrap" style={{ marginTop: 12 }}><table data-rt=""><thead><tr><th>Team</th><th>Kind</th><th>Lead</th><th>People</th><th></th></tr></thead><tbody>
      {data.teams.map((t) => <tr key={t.id}><td data-label="Team"><b>{t.name}</b></td><td data-label="Kind">{KIND[t.kind]}</td><td data-label="Lead">{t.leadUserId ? who(byId.get(t.leadUserId)) : '—'}</td>
        <td data-label="People">{t.members.length}</td><td data-label=""><button className="ghost small" onClick={() => setOpen(t)}>Edit</button></td></tr>)}
    </tbody></table></div>}
    {open && <TeamEditor team={open === 'new' ? null : open} people={data.members.filter((p) => !p.isOwner)} onClose={() => setOpen(null)} onDone={(msg) => { setOpen(null); toast(msg); load(); }} />}
  </div>);
}

function TeamEditor({ team, people, onClose, onDone }: { team: Team | null; people: Person[]; onClose: () => void; onDone: (msg: string) => void }) {
  const [f, setF] = useState({ name: team?.name ?? '', kind: team?.kind ?? 'product', leadUserId: team?.leadUserId ?? '', members: new Set(team?.members ?? []) });
  const [err, setErr] = useState('');
  async function save() {
    setErr('');
    const body = { name: f.name.trim(), kind: f.kind, leadUserId: f.leadUserId || null, members: [...f.members] };
    try {
      if (team) await api(`/v1/teams/${team.id}`, { method: 'PATCH', body }); else await api('/v1/teams', { body });
      onDone(team ? 'Team saved. It applies at once.' : 'Team made');
    } catch (x) { setErr(errText(x)); }
  }
  async function remove() {
    if (!team || !confirm(`Delete the team "${team.name}"? People stay in your business; only the team goes.`)) return;
    try { await api(`/v1/teams/${team.id}`, { method: 'DELETE' }); onDone('Team deleted'); } catch (x) { setErr(errText(x)); }
  }
  return (<Modal title={team ? team.name : 'New team'} onClose={onClose} footer={<>
    {team && <button className="danger" onClick={remove}>Delete</button>}
    <button className="ghost" onClick={onClose}>Close</button>
    <button className="primary" disabled={!f.name.trim()} onClick={save}>Save</button></>}>
    <Field label="Team name" hint="For example: Paints, North Delhi, Dealers"><input value={f.name} maxLength={80} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
    <Field label="Kind"><select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Team['kind'] })}>{(Object.keys(KIND) as Team['kind'][]).map((k) => <option key={k} value={k}>{KIND[k]}</option>)}</select></Field>
    <Field label="Team lead (TL)" hint="Sees the team like a member."><select value={f.leadUserId} onChange={(e) => setF({ ...f, leadUserId: e.target.value })}><option value="">None</option>{people.map((p) => <option key={p.id} value={p.id}>{who(p)}</option>)}</select></Field>
    <Field label="People in this team">
      {people.length === 0 ? <p className="muted">Add people in the Team tab first.</p> : people.map((p) => <label key={p.id} style={CHECK}>
        <input type="checkbox" style={BOX} checked={f.members.has(p.id)} onChange={(e) => { const n = new Set(f.members); e.target.checked ? n.add(p.id) : n.delete(p.id); setF({ ...f, members: n }); }} />
        <span>{who(p)}{p.status === 'inactive' ? ' (inactive)' : ''}</span></label>)}
    </Field>
    {err && <div className="err">{err}</div>}
  </Modal>);
}
