'use client';
import { useEffect, useState } from 'react';
import { errText } from '../../../lib/api';
import { adminApi, adminBlobUrl, when } from '../../../lib/admin';

type Row = { id: string; type: string; title: string; status: string; priority: string; app: string | null; business: string; tenantId: string; pilot: boolean; merged: number; votes: number; userMessages: number; onBoard: boolean; taskStatus: string; updatedAt: string };
type Detail = { id: string; type: string; title: string; detail: string | null; status: string; priority: string; page: string | null; app: string | null; browser: string | null; hasScreenshot: boolean; createdAt: string;
  onBoard: boolean; boardTitle: string | null; taskStatus: string; mergedInto: string | null; business: string; askerEmail: string | null; businesses: number; people: number;
  messages: { id: string; author: 'user' | 'team'; body: string; internal: boolean; createdAt: string }[]; merged: { id: string; title: string; business: string; createdAt: string }[];
  errors: { note: string; lines: string[] } | null };
type Top = { id: string; type: string; title: string; status: string; taskStatus: string; onBoard: boolean; businesses: number; people: number; paid: number; pilot: number };
const TYPE: Record<string, string> = { bug: '🐞', idea: '💡', question: '❓' };
const STATUSES = ['new', 'seen', 'planned', 'in_progress', 'done', 'wont_do'];
const LABEL: Record<string, string> = { new: 'New', seen: 'Seen', planned: 'Planned', in_progress: 'Being built', done: 'Done', wont_do: 'Not planned' };

/** N11: subscribers' feedback — inbox, most asked, alike tickets to merge. Answers reach the sender's bell (and mail). */
export default function AdminFeedback() {
  const [tab, setTab] = useState<'inbox' | 'top' | 'groups'>('inbox');
  const [f, setF] = useState({ type: '', status: '', pilot: false, task: '' });
  const [rows, setRows] = useState<Row[] | null>(null); const [newCount, setNew] = useState(0);
  const [top, setTop] = useState<Top[] | null>(null); const [groups, setGroups] = useState<{ id: string; title: string; type: string }[][] | null>(null);
  const [open, setOpen] = useState<string | null>(null); const [err, setErr] = useState('');
  const load = () => {
    const p = new URLSearchParams(); if (f.type) p.set('type', f.type); if (f.status) p.set('status', f.status); if (f.pilot) p.set('pilot', '1'); if (f.task) p.set('task', f.task);
    adminApi<{ data: Row[]; newCount: number }>(`/v1/admin/feedback?${p}`).then((r) => { setRows(r.data); setNew(r.newCount); }).catch((e) => setErr(errText(e)));
    adminApi<{ data: Top[] }>('/v1/admin/feedback/most-requested').then((r) => setTop(r.data)).catch(() => {});
    adminApi<{ data: { id: string; title: string; type: string }[][] }>('/v1/admin/feedback/groups').then((r) => setGroups(r.data)).catch(() => {});
  };
  useEffect(load, [f]);   // eslint-disable-line react-hooks/exhaustive-deps
  if (open) return <TicketAdmin id={open} all={rows ?? []} onBack={() => { setOpen(null); load(); }} onOpen={setOpen} />;
  return (<>
    <h1 style={{ marginTop: 0 }}>Feedback</h1>
    <p className="muted">Bugs, ideas and questions from businesses. Answers go to the sender's bell (and e-mail when mail is set up). Merge the same ask, put ideas on the board, and send the most asked to the task list.</p>
    {err && <div className="err">{err}</div>}
    <div className="row" style={{ gap: 6, flexWrap: 'wrap', margin: '12px 0' }}>
      <button className={tab === 'inbox' ? 'primary' : 'ghost'} onClick={() => setTab('inbox')}>Inbox{newCount ? ` (${newCount} new)` : ''}</button>
      <button className={tab === 'top' ? 'primary' : 'ghost'} onClick={() => setTab('top')}>Most asked</button>
      <button className={tab === 'groups' ? 'primary' : 'ghost'} onClick={() => setTab('groups')}>Alike{groups?.length ? ` (${groups.length})` : ''}</button>
    </div>
    {tab === 'inbox' && <>
      <div className="row adm-filters" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
        <select value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })} aria-label="Type"><option value="">All types</option><option value="bug">🐞 Bugs</option><option value="idea">💡 Ideas</option><option value="question">❓ Questions</option></select>
        <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })} aria-label="Status"><option value="">Any status</option>{STATUSES.map((s) => <option key={s} value={s}>{LABEL[s]}</option>)}</select>
        <select value={f.task} onChange={(e) => setF({ ...f, task: e.target.value })} aria-label="Task list"><option value="">Task list: any</option><option value="approved">Approved for tasks</option><option value="added">In the task list</option></select>
        <label className="row" style={{ gap: 4, alignItems: 'center' }}><input type="checkbox" checked={f.pilot} onChange={(e) => setF({ ...f, pilot: e.target.checked })} /> Pilot only</label>
      </div>
      {rows === null ? <p className="muted">Loading…</p> : rows.length === 0 ? <div className="card"><p className="muted">Nothing here yet.</p></div> :
        <div className="card tablewrap" style={{ padding: 0 }}><table>
          <thead><tr><th>Ticket</th><th>Business</th><th>Status</th><th>Asked by</th><th>Updated</th></tr></thead>
          <tbody>{rows.map((r) => <tr key={r.id} className="click" onClick={() => setOpen(r.id)}>
            <td>{TYPE[r.type]} <b>{r.title}</b>{r.app && <span className="badge info" style={{ marginLeft: 6 }}>{r.app}</span>}{r.priority !== 'normal' && <span className={`badge ${r.priority === 'urgent' || r.priority === 'high' ? 'bad' : ''}`} style={{ marginLeft: 6 }}>{r.priority}</span>}{r.onBoard && <span className="badge ok" style={{ marginLeft: 6 }}>board</span>}</td>
            <td>{r.business}{r.pilot && <span className="badge warn" style={{ marginLeft: 6 }}>pilot</span>}</td>
            <td><span className="badge">{LABEL[r.status]}</span>{r.taskStatus !== 'none' && <span className="badge info" style={{ marginLeft: 6 }}>{r.taskStatus === 'added' ? 'in tasks' : 'for tasks'}</span>}</td>
            <td>{1 + r.merged}{r.votes ? ` + ${r.votes} 👍` : ''}</td><td>{when(r.updatedAt)}</td></tr>)}</tbody></table></div>}
    </>}
    {tab === 'top' && (top === null ? <p className="muted">Loading…</p> : top.length === 0 ? <div className="card"><p className="muted">No open bugs or ideas yet.</p></div> :
      <div className="card tablewrap" style={{ padding: 0 }}><table>
        <thead><tr><th>Ask</th><th>Businesses</th><th>People</th><th>Paid</th><th>Pilot</th><th>Task list</th></tr></thead>
        <tbody>{top.map((t) => <tr key={t.id} className="click" onClick={() => setOpen(t.id)}><td>{TYPE[t.type]} <b>{t.title}</b> <span className="badge">{LABEL[t.status]}</span></td>
          <td><b>{t.businesses}</b></td><td>{t.people}</td><td>{t.paid}</td><td>{t.pilot}</td><td>{t.taskStatus === 'none' ? '—' : t.taskStatus === 'added' ? 'In the task list' : 'Approved'}</td></tr>)}</tbody></table></div>)}
    {tab === 'groups' && (groups === null ? <p className="muted">Loading…</p> : groups.length === 0 ? <div className="card"><p className="muted">No alike open tickets right now.</p></div> :
      groups.map((g, i) => <div key={i} className="card" style={{ marginBottom: 10 }}><div className="muted" style={{ fontSize: '.85rem', marginBottom: 6 }}>These look like the same ask. Open one and merge the others into it.</div>
        {g.map((x) => <div key={x.id}><button className="linklike" onClick={() => setOpen(x.id)}>{TYPE[x.type]} {x.title}</button></div>)}</div>))}
  </>);
}

function TicketAdmin({ id, all, onBack, onOpen }: { id: string; all: Row[]; onBack: () => void; onOpen: (id: string) => void }) {
  const [d, setD] = useState<Detail | null>(null); const [err, setErr] = useState(''); const [text, setText] = useState(''); const [internal, setInternal] = useState(false);
  const [shot, setShot] = useState<string | null>(null); const [boardTitle, setBoardTitle] = useState(''); const [into, setInto] = useState('');
  const set = (x: Detail) => { setD(x); setBoardTitle(x.boardTitle ?? x.title); };
  useEffect(() => { adminApi<Detail>(`/v1/admin/feedback/${id}`).then(set).catch((e) => setErr(errText(e))); }, [id]);
  const patch = (b: Record<string, unknown>) => adminApi<Detail>(`/v1/admin/feedback/${id}`, { method: 'PATCH', body: b }).then(set).catch((e) => setErr(errText(e)));
  async function reply() { await adminApi<Detail>(`/v1/admin/feedback/${id}/reply`, { body: { body: text, internal } }).then((x) => { set(x); setText(''); }).catch((e) => setErr(errText(e))); }
  async function merge() { if (!into) return; await adminApi<Detail>(`/v1/admin/feedback/${id}/merge`, { body: { into } }).then((x) => onOpen(x.id)).catch((e) => setErr(errText(e))); }
  if (err && !d) return <div className="err">{err} <button className="ghost small" onClick={onBack}>Back</button></div>;
  if (!d) return <p className="muted">Loading…</p>;
  return (<div className="card">
    <button className="ghost small" onClick={onBack}>← Feedback</button>
    <h2 style={{ margin: '10px 0 4px' }}>{TYPE[d.type]} {d.title}</h2>
    <div className="muted" style={{ fontSize: '.85rem' }}>{d.business}{d.askerEmail ? ` · ${d.askerEmail}` : ''} · {when(d.createdAt)} · asked by {d.businesses} {d.businesses === 1 ? 'business' : 'businesses'}, {d.people} {d.people === 1 ? 'person' : 'people'}</div>
    <div className="muted" style={{ fontSize: '.8rem' }}>Page {d.page ?? '—'}{d.app ? ` · app ${d.app}` : ''}{d.browser ? ` · ${d.browser.slice(0, 90)}` : ''}</div>
    {err && <div className="err">{err}</div>}
    {d.mergedInto ? <div className="notice">Merged into another ticket. <button className="linklike" onClick={() => onOpen(d.mergedInto!)}>Open it</button></div> : <>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', margin: '10px 0', alignItems: 'center' }}>
        <label>Status <select value={d.status} onChange={(e) => patch({ status: e.target.value })}>{STATUSES.map((s) => <option key={s} value={s}>{LABEL[s]}</option>)}</select></label>
        <label>Priority <select value={d.priority} onChange={(e) => patch({ priority: e.target.value })}>{['low', 'normal', 'high', 'urgent'].map((p) => <option key={p}>{p}</option>)}</select></label>
        <label>Task list <select value={d.taskStatus} onChange={(e) => patch({ taskStatus: e.target.value })}><option value="none">—</option><option value="approved">Put it on the task list</option><option value="added">Added to the task list</option></select></label>
      </div>
      {d.type !== 'question' && <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <input style={{ flex: '1 1 240px' }} value={boardTitle} maxLength={140} onChange={(e) => setBoardTitle(e.target.value)} aria-label="Title on the board" />
        {d.onBoard ? <><button className="ghost small" onClick={() => patch({ boardTitle })}>Save board title</button><button className="ghost small" onClick={() => patch({ onBoard: false })}>Take off the board</button></>
          : <button className="primary small" onClick={() => patch({ onBoard: true, boardTitle })}>Put on the feature board</button>}
        <span className="muted" style={{ fontSize: '.8rem' }}>The board shows only this title, the status and votes — check it has no business details.</span>
      </div>}
    </>}
    {d.detail && <p style={{ whiteSpace: 'pre-wrap' }}>{d.detail}</p>}
    {d.hasScreenshot && (shot ? <img src={shot} alt="Screenshot" style={{ maxWidth: '100%', borderRadius: 8, border: '1px solid var(--line)' }} /> : <button className="ghost small" onClick={async () => setShot(await adminBlobUrl(`/v1/admin/feedback/${id}/screenshot`))}>🖼️ Screenshot</button>)}
    {d.errors && <details style={{ margin: '10px 0' }}><summary>Errors around this time</summary><p className="muted" style={{ fontSize: '.8rem' }}>{d.errors.note}</p><pre style={{ whiteSpace: 'pre-wrap', fontSize: '.78rem' }}>{d.errors.lines.join('\n') || 'No errors in that summary.'}</pre></details>}
    {d.merged.length > 0 && <><h3>Merged into this ({d.merged.length})</h3>{d.merged.map((m) => <div key={m.id} className="muted" style={{ fontSize: '.85rem' }}>{m.title} · {m.business} · {when(m.createdAt)}</div>)}</>}
    <h3>Conversation</h3>
    {d.messages.length === 0 ? <p className="muted">No messages yet.</p> : d.messages.map((m) => <div key={m.id} className={`fb-msg ${m.author}`} style={m.internal ? { background: 'var(--warn-soft)' } : undefined}>
      <div className="muted" style={{ fontSize: '.78rem' }}>{m.author === 'team' ? (m.internal ? 'Team note (not shown to them)' : 'One team') : 'Subscriber'} · {when(m.createdAt)}</div><div style={{ whiteSpace: 'pre-wrap' }}>{m.body}</div></div>)}
    <textarea rows={3} style={{ width: '100%', marginTop: 8 }} maxLength={5000} value={text} onChange={(e) => setText(e.target.value)} placeholder="Reply to the business…" />
    <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
      <label className="row" style={{ gap: 4, alignItems: 'center' }}><input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} /> Team note only</label>
      <button className="primary" disabled={!text.trim()} onClick={reply}>{internal ? 'Save note' : 'Send reply'}</button>
    </div>
    {!d.mergedInto && <div className="row" style={{ gap: 6, marginTop: 14, flexWrap: 'wrap', alignItems: 'center' }}>
      <span className="muted">Same ask as:</span>
      <select value={into} onChange={(e) => setInto(e.target.value)} style={{ flex: '1 1 220px' }} aria-label="Merge into"><option value="">Choose a ticket…</option>{all.filter((r) => r.id !== id).map((r) => <option key={r.id} value={r.id}>{TYPE[r.type]} {r.title} — {r.business}</option>)}</select>
      <button className="ghost small" disabled={!into} onClick={merge}>Merge into it</button>
    </div>}
  </div>);
}
