'use client';
import { useEffect, useState } from 'react';
import { api, errText } from '../../../lib/api';
import { PageHead, useToast, useWorkspace } from '../../ui';

/**
 * N20 Setup Assistant: a few questions (each can be skipped), a summary of what One will set up, then one button.
 * Works without AI (presets); with the AI app + key, "what do you sell" picks the type and Leads fields.
 */
type Role = { key: string; label: string; role: string };
type Field = { key: string; label: string; type: string; options?: string[] };
type Preset = { type: string; label: string; labelHi: string; apps: string[]; staff: Role[]; team: string; leadStages: { label: string }[]; leadFields: Field[];
  helpdesk: string[]; whatsappStarters: string[]; emailTemplates: string[]; productColumns: string[] };
type Step = { step: string; status: 'ok' | 'skipped' | 'failed'; detail: string };
type Person = { name: string; role: string; email: string };
const ORDER_FROM: [string, string][] = [['whatsapp', 'WhatsApp'], ['phone', 'Phone'], ['shop', 'Shop / counter'], ['indiamart', 'IndiaMART'], ['website', 'Website'], ['ads', 'Facebook / Google ads'], ['email', 'Email']];
const STEPS = ['Business', 'What you sell', 'Your team', 'Orders', 'GST & data', 'Summary'];

export default function Setup() {
  const toast = useToast(); const { refresh } = useWorkspace();
  const [presets, setPresets] = useState<Preset[] | null>(null); const [done, setDone] = useState<{ type: string; at: string } | null>(null);
  const [i, setI] = useState(0); const [type, setType] = useState(''); const [sells, setSells] = useState('');
  const [fields, setFields] = useState<Field[] | null>(null); const [source, setSource] = useState<'preset' | 'ai' | null>(null);
  const [people, setPeople] = useState<Person[]>([]); const [orderFrom, setOrderFrom] = useState<string[]>([]);
  const [gst, setGst] = useState(true); const [dataWhere, setDataWhere] = useState<'one' | 'sheet'>('one');
  const [busy, setBusy] = useState(false); const [result, setResult] = useState<{ steps: Step[]; people: { name: string; code?: string; link?: string }[] } | null>(null);
  useEffect(() => { api<{ presets: Preset[]; done: { type: string; at: string } | null }>('/v1/setup').then((r) => { setPresets(r.presets); setDone(r.done); if (r.done) setType(r.done.type); }).catch((x) => toast(errText(x), true)); }, [toast]);
  if (!presets) return <p className="muted">Loading…</p>;
  const p = presets.find((x) => x.type === (type || 'other'))!;

  async function suggest() {
    if (sells.trim().length < 2) return setI(2);
    setBusy(true);
    try { const r = await api<{ type: string | null; leadFields: Field[] | null; source: 'preset' | 'ai' }>('/v1/setup/suggest', { body: { sells } });
      if (r.type && !type) setType(r.type); setFields(r.leadFields); setSource(r.source); } catch { /* the preset is enough */ }
    finally { setBusy(false); setI(2); }
  }
  async function apply() {
    setBusy(true);
    try {
      const r = await api<{ steps: Step[]; people: { name: string; code?: string; link?: string }[] }>('/v1/setup/apply', { body: {
        type: p.type, ...(sells.trim() ? { sells: sells.trim() } : {}), orderFrom, gst, dataWhere,
        employees: people.filter((x) => x.name.trim()).map((x) => ({ name: x.name.trim(), role: x.role, ...(x.email.trim() ? { email: x.email.trim() } : {}) })),
        ...(fields?.length ? { leadFields: fields } : {}) } });
      setResult(r); void refresh(); toast('Set-up done. Ho gaya!');
    } catch (x) { toast(errText(x), true); } finally { setBusy(false); }
  }

  if (result) return (<>
    <PageHead title="Set-up done" sub="Ye sab ban gaya. Kuch bhi baad me Settings aur apps me badal sakte hain." />
    <div className="card tablewrap" style={{ padding: 0 }}><table><thead><tr><th>What</th><th>Result</th><th>Detail</th></tr></thead>
      <tbody>{result.steps.map((s) => <tr key={s.step}><td>{s.step.replace(':', ' · ')}</td><td><span className={`badge ${s.status === 'ok' ? 'ok' : s.status === 'failed' ? 'warn' : ''}`}>{s.status}</span></td><td style={{ fontSize: '.9rem' }}>{s.detail}</td></tr>)}</tbody></table></div>
    {result.people.length > 0 && <div className="card" style={{ marginTop: 12 }}><b>Your team&apos;s logins</b><p className="muted" style={{ margin: '4px 0' }}>Send each person their link on WhatsApp: they set their own PIN or password.</p>
      <ul>{result.people.map((x) => <li key={x.name}>{x.name}{x.code ? ` — code ${x.code}` : ''}{x.link && <> — <button className="linklike" onClick={() => navigator.clipboard.writeText(x.link!).then(() => toast('Link copied'))}>copy link</button></>}</li>)}</ul></div>}
    <p><a className="primary" href="/app" style={{ textDecoration: 'none', padding: '8px 14px', borderRadius: 9 }}>Go to Home</a></p>
  </>);

  const next = () => setI((x) => Math.min(x + 1, STEPS.length - 1));
  return (<>
    <PageHead title="Set up One for your business" sub="Kuch sawaal — har ek chhod bhi sakte hain. Aakhir me dikhega kya banega, phir aap haan karein." />
    {done && <div className="notice">Already set up as <b>{presets.find((x) => x.type === done.type)?.label ?? done.type}</b>. Running it again adds only what is missing; nothing is doubled.</div>}
    <div className="row" style={{ gap: 6, flexWrap: 'wrap', margin: '8px 0 14px' }}>{STEPS.map((s, k) => <button key={s} className={k === i ? 'primary small' : 'ghost small'} onClick={() => setI(k)}>{k + 1}. {s}</button>)}</div>
    <div className="card">
      {i === 0 && <><b>What kind of business is it? <span className="muted">(Aapka business kya hai?)</span></b>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8, marginTop: 10 }}>
          {presets.map((x) => <button key={x.type} className={type === x.type ? 'primary' : 'ghost'} onClick={() => { setType(x.type); setPeople((ps) => ps.map((q) => ({ ...q, role: x.staff[0]!.key }))); next(); }}>{x.label}<br /><span style={{ fontSize: '.8rem', opacity: .8 }}>{x.labelHi}</span></button>)}
        </div></>}
      {i === 1 && <><b>What do you sell? <span className="muted">(Kya bechte hain?)</span></b>
        <input value={sells} onChange={(e) => setSells(e.target.value)} placeholder="e.g. Asian Paints and hardware, wholesale in Delhi" maxLength={300} style={{ width: '100%', marginTop: 8 }} />
        <p className="muted" style={{ fontSize: '.85rem' }}>With your AI app connected, AI reads this and suggests the right fields; without it One uses the ready-made set-up.</p>
        <p><button className="primary" disabled={busy} onClick={suggest}>{busy ? 'Reading…' : 'Next'}</button> <button className="ghost" onClick={next}>Skip</button></p></>}
      {i === 2 && <><b>Who works with you? <span className="muted">(Kaun kya karta hai? — chhod bhi sakte hain)</span></b>
        <p className="muted" style={{ fontSize: '.85rem', margin: '4px 0' }}>With an email they get an invite; without, an employee code + PIN (no email needed).</p>
        {people.map((x, k) => <div key={k} className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
          <input value={x.name} onChange={(e) => setPeople(people.map((q, j) => j === k ? { ...q, name: e.target.value } : q))} placeholder="Name" style={{ flex: '1 1 140px' }} />
          <select value={x.role} onChange={(e) => setPeople(people.map((q, j) => j === k ? { ...q, role: e.target.value } : q))}>{p.staff.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}</select>
          <input value={x.email} onChange={(e) => setPeople(people.map((q, j) => j === k ? { ...q, email: e.target.value } : q))} placeholder="Email (optional)" style={{ flex: '1 1 160px' }} />
          <button className="ghost small" onClick={() => setPeople(people.filter((_, j) => j !== k))}>Remove</button></div>)}
        <p>{people.length < 20 && <button className="ghost small" onClick={() => setPeople([...people, { name: '', role: p.staff[0]!.key, email: '' }])}>+ Add a person</button>}</p>
        <p><button className="primary" onClick={next}>Next</button></p></>}
      {i === 3 && <><b>Where do orders / enquiries come from? <span className="muted">(Order kahan se aate hain?)</span></b>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginTop: 8 }}>{ORDER_FROM.map(([k, l]) => <label key={k} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={orderFrom.includes(k)} onChange={(e) => setOrderFrom(e.target.checked ? [...orderFrom, k] : orderFrom.filter((x) => x !== k))} />{l}</label>)}</div>
        <p><button className="primary" onClick={next}>Next</button></p></>}
      {i === 4 && <><b>GST and where your data is kept</b>
        <label style={{ display: 'block', marginTop: 8 }}><input type="checkbox" checked={gst} onChange={(e) => setGst(e.target.checked)} /> We have GST <span className="muted">(GST hai)</span></label>
        <label style={{ display: 'block', marginTop: 8 }}><input type="radio" checked={dataWhere === 'one'} onChange={() => setDataWhere('one')} /> Keep my data in One <span className="muted">(simplest)</span></label>
        <label style={{ display: 'block' }}><input type="radio" checked={dataWhere === 'sheet'} onChange={() => setDataWhere('sheet')} /> In a Google Sheet in my Drive <span className="muted">(you connect it after this)</span></label>
        <p><button className="primary" onClick={next}>See summary</button></p></>}
      {i === 5 && <><b>One will set this up <span className="muted">(ye banega)</span>: {p.label}</b>
        <ul style={{ lineHeight: 1.7 }}>
          <li><b>Apps</b> (free trial): {[...new Set([...p.apps, ...(orderFrom.some((o) => ['indiamart', 'website', 'ads'].includes(o)) ? ['leads'] : []), ...(orderFrom.includes('whatsapp') ? ['whatsapp'] : []), ...(orderFrom.includes('email') ? ['email'] : [])])].join(', ')}</li>
          <li><b>Team</b>: {people.filter((x) => x.name.trim()).length ? `${people.filter((x) => x.name.trim()).map((x) => `${x.name} (${p.staff.find((r) => r.key === x.role)?.label})`).join(', ')}; team "${p.team}"` : 'nobody yet (add later in Settings → Team)'}</li>
          <li><b>Leads</b>: {p.leadStages.map((s) => s.label).join(' → ')}; fields {(fields ?? p.leadFields).map((f) => f.label).join(', ') || '—'}{source === 'ai' ? ' (suggested by your AI)' : ''}</li>
          <li><b>Helpdesk</b>: {p.helpdesk.join(', ')}</li>
          <li><b>Email templates</b>: {p.emailTemplates.join(', ')}</li>
          <li><b>WhatsApp templates</b> (suggested; you send them to Meta after connecting): {p.whatsappStarters.join(', ')}</li>
          <li><b>Products CSV</b> columns: {p.productColumns.join(', ')}</li>
          {gst && <li>Add your GSTIN in Settings → Business details.</li>}
          {dataWhere === 'sheet' && <li>Connect your Google Sheet from App Store → app → Database.</li>}
        </ul>
        <p><button className="primary" disabled={busy} onClick={apply}>{busy ? 'Setting up…' : 'Yes, set it up (Haan, set up karo)'}</button></p></>}
    </div>
  </>);
}
