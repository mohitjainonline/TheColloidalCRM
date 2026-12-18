'use client';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { api, errText, getSession } from '../../../lib/api';
import { Empty, PageHead } from '../../ui';
import { FeedbackButton, TYPES } from '../feedback-button';

type Ticket = { id: string; type: 'bug' | 'idea' | 'question'; title: string; detail: string | null; status: string; createdAt: string; updatedAt: string; replies?: number; hasScreenshot: boolean; joined: { title: string; status: string } | null };
type Full = Ticket & { messages: { id: string; author: 'user' | 'team'; body: string; createdAt: string }[] };
type Idea = { id: string; title: string; status: string; votes: number; voted: boolean };
const STATUS: Record<string, [string, string]> = { new: ['New', ''], seen: ['Seen', 'info'], planned: ['Planned', 'info'], in_progress: ['Being built', 'warn'], done: ['Done', 'ok'], wont_do: ['Not planned', 'bad'] };
const icon = (t: string) => TYPES.find((x) => x[0] === t)?.[1] ?? '';
const when = (v: string) => new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const St = ({ s }: { s: string }) => <span className={`badge ${STATUS[s]?.[1] ?? ''}`}>{STATUS[s]?.[0] ?? s}</span>;

/** N11: the person's tickets to the One team (the business's, for its owner) and the feature board. */
export default function FeedbackPage() { return <Suspense fallback={<p className="muted">Loading…</p>}><Feedback /></Suspense>; }

function Feedback() {
  const q = useSearchParams(); const router = useRouter();
  const tab = q.get('tab') === 'board' ? 'board' : 'mine';
  const open = q.get('t');
  const [rows, setRows] = useState<Ticket[] | null>(null); const [board, setBoard] = useState<Idea[] | null>(null); const [err, setErr] = useState('');
  const load = useCallback(() => {
    api<{ data: Ticket[] }>('/v1/feedback').then((r) => setRows(r.data)).catch((e) => setErr(errText(e)));
    api<{ data: Idea[] }>('/v1/feedback/board').then((r) => setBoard(r.data)).catch(() => setBoard([]));
  }, []);
  useEffect(() => { load(); }, [load]);
  const go = (p: string) => router.push(`/app/feedback${p}`);
  async function vote(i: Idea) {
    try { const r = await api<{ votes: number; voted: boolean }>(`/v1/feedback/${i.id}/vote`, { method: i.voted ? 'DELETE' : 'POST' }); setBoard((b) => b?.map((x) => (x.id === i.id ? { ...x, ...r } : x)) ?? null); }
    catch (e) { setErr(errText(e)); }
  }
  return (<>
    <PageHead title="Feedback" sub="Tell the One team what broke, what you need, or ask anything. Ideas many businesses ask for get built first." actions={<FeedbackButton label />} />
    <div className="row" style={{ gap: 6, marginBottom: 12 }}>
      <button className={tab === 'mine' ? 'primary' : 'ghost'} onClick={() => go('')}>My tickets</button>
      <button className={tab === 'board' ? 'primary' : 'ghost'} onClick={() => go('?tab=board')}>Feature board</button>
    </div>
    {err && <div className="err">{err}</div>}
    {open ? <TicketView id={open} onBack={() => { go(''); load(); }} /> : tab === 'mine' ? (
      rows === null ? <p className="muted">Loading…</p> : rows.length === 0 ? <div className="card"><Empty icon="💬" title="No tickets yet" text="Found a problem or have an idea? Press Feedback (at the top of every page). You will see the team's answers here." action={<FeedbackButton />} /></div> :
        <div className="card tablewrap" style={{ padding: 0 }}><table>
          <thead><tr><th>What</th><th>Status</th><th>Updated</th></tr></thead>
          <tbody>{rows.map((t) => <tr key={t.id} className="click" onClick={() => go(`?t=${t.id}`)}>
            <td>{icon(t.type)} <b>{t.title}</b>{t.joined && <div className="muted" style={{ fontSize: '.8rem' }}>Joined: {t.joined.title}</div>}{!!t.replies && <div className="muted" style={{ fontSize: '.8rem' }}>💬 {t.replies} {t.replies === 1 ? 'reply' : 'replies'} from the team</div>}</td>
            <td><St s={t.joined?.status ?? t.status} /></td><td>{when(t.updatedAt)}</td></tr>)}</tbody></table></div>
    ) : (
      board === null ? <p className="muted">Loading…</p> : board.length === 0 ? <div className="card"><Empty icon="🗳️" title="No ideas on the board yet" text="The One team puts ideas here so every business can vote. Send yours with Feedback." /></div> :
        <div className="card tablewrap" style={{ padding: 0 }}><table>
          <thead><tr><th>Idea</th><th>Status</th><th>Votes</th></tr></thead>
          <tbody>{board.map((i) => <tr key={i.id}><td><b>{i.title}</b></td><td><St s={i.status} /></td>
            <td><button className={i.voted ? 'primary small' : 'ghost small'} disabled={i.status === 'done'} onClick={() => vote(i)} aria-pressed={i.voted}>{i.voted ? '✓ ' : '+1 '}{i.votes}</button></td></tr>)}</tbody></table></div>
    )}
  </>);
}

function TicketView({ id, onBack }: { id: string; onBack: () => void }) {
  const [t, setT] = useState<Full | null>(null); const [err, setErr] = useState(''); const [text, setText] = useState(''); const [shot, setShot] = useState<string | null>(null);
  useEffect(() => { api<Full>(`/v1/feedback/${id}`).then(setT).catch((e) => setErr(errText(e))); }, [id]);
  async function showShot() {
    const s = getSession(); const r = await fetch(`/api/v1/feedback/${id}/screenshot`, { headers: s ? { authorization: `Bearer ${s.accessToken}` } : {} });
    if (r.ok) setShot(URL.createObjectURL(await r.blob()));
  }
  async function reply() { try { setT(await api<Full>(`/v1/feedback/${id}/reply`, { body: { body: text } })); setText(''); } catch (e) { setErr(errText(e)); } }
  if (err) return <div className="err">{err} <button className="ghost small" onClick={onBack}>Back</button></div>;
  if (!t) return <p className="muted">Loading…</p>;
  return (<div className="card">
    <button className="ghost small" onClick={onBack}>← My tickets</button>
    <h2 style={{ margin: '10px 0 4px' }}>{icon(t.type)} {t.title}</h2>
    <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}><St s={t.joined?.status ?? t.status} /><span className="muted" style={{ fontSize: '.85rem' }}>sent {when(t.createdAt)}</span></div>
    {t.joined && <div className="notice" style={{ marginTop: 10 }}>Other businesses asked for the same. Your ticket joined “{t.joined.title}”; you will hear when it is done.</div>}
    {t.detail && <p style={{ whiteSpace: 'pre-wrap' }}>{t.detail}</p>}
    {t.hasScreenshot && (shot ? <img src={shot} alt="Your screenshot" style={{ maxWidth: '100%', borderRadius: 8, border: '1px solid var(--line)' }} /> : <button className="ghost small" onClick={showShot}>🖼️ Show screenshot</button>)}
    <h3>Conversation</h3>
    {t.messages.length === 0 ? <p className="muted">No answer yet. The team reads every ticket.</p> :
      t.messages.map((m) => <div key={m.id} className={`fb-msg ${m.author}`}><div className="muted" style={{ fontSize: '.78rem' }}>{m.author === 'team' ? 'One team' : 'You'} · {when(m.createdAt)}</div><div style={{ whiteSpace: 'pre-wrap' }}>{m.body}</div></div>)}
    <label className="fb-field" style={{ marginTop: 10 }}>Add a message<textarea rows={3} maxLength={5000} value={text} onChange={(e) => setText(e.target.value)} /></label>
    <button className="primary" disabled={!text.trim()} onClick={reply}>Send</button>
  </div>);
}
