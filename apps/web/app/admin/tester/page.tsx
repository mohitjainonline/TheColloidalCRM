'use client';
import { useEffect, useState } from 'react';
import { errText } from '../../../lib/api';
import { adminApi, adminBlobUrl, when } from '../../../lib/admin';

type S = { id: string; kind: 'bug' | 'ui' | 'idea'; app: string | null; title: string; detail: string | null; screenshot: string | null; status: string; note: string | null; createdAt: string; reportAt: string | null };
const KIND: Record<string, string> = { bug: '🐞 Bug', ui: '🎨 UI', idea: '💡 Idea' };
const TABS = [['pending', 'Waiting for you'], ['approved', 'Approved'], ['added', 'In the task list'], ['rejected', 'Rejected']] as const;

/** N14 (place for it): the weekly tester's suggestions. Approved ones go into the task list; rejected ones never come back. */
export default function Tester() {
  const [tab, setTab] = useState<string>('pending');
  const [rows, setRows] = useState<S[] | null>(null); const [reports, setReports] = useState<{ id: string; runAt: string; summary: string | null }[]>([]);
  const [err, setErr] = useState(''); const [shot, setShot] = useState<string | null>(null);
  const load = () => adminApi<{ suggestions: S[]; reports: { id: string; runAt: string; summary: string | null }[] }>(`/v1/admin/tester?status=${tab}`).then((r) => { setRows(r.suggestions); setReports(r.reports); }).catch((e) => setErr(errText(e)));
  useEffect(() => { setRows(null); load(); }, [tab]);   // eslint-disable-line react-hooks/exhaustive-deps
  async function decide(s: S, status: 'approved' | 'rejected' | 'added') {
    const note = status === 'rejected' ? prompt('Why not? (optional)') ?? undefined : undefined;
    await adminApi(`/v1/admin/tester/${s.id}/decide`, { body: { status, ...(note ? { note } : {}) } }).then(load).catch((e) => setErr(errText(e)));
  }
  async function open(name: string) { const u = await adminBlobUrl(`/v1/admin/tester/screenshots/${encodeURIComponent(name)}`); if (u) setShot(u); else setErr('Screenshot not found'); }
  return (<>
    <h1 style={{ marginTop: 0 }}>Tester</h1>
    <p className="muted">Once a week a tester uses every app like a real business and writes what broke, what is hard to use and ideas. Nothing goes into the task list until you approve it. A rejected suggestion is not suggested again.</p>
    {reports[0] && <div className="notice">Last report: {when(reports[0].runAt)}{reports[0].summary ? ` — ${reports[0].summary}` : ''}</div>}
    {err && <div className="err">{err}</div>}
    <div className="row" style={{ gap: 6, flexWrap: 'wrap', margin: '12px 0' }}>{TABS.map(([k, l]) => <button key={k} className={tab === k ? 'primary' : 'ghost'} onClick={() => setTab(k)}>{l}</button>)}</div>
    {rows === null ? <p className="muted">Loading…</p> : rows.length === 0 ? <div className="card"><p className="muted">{tab === 'pending' ? 'Nothing waiting. The tester has not reported yet, or you have decided everything.' : 'Nothing here.'}</p></div> :
      rows.map((s) => <div key={s.id} className="card" style={{ marginBottom: 10 }}>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}><span className="badge">{KIND[s.kind]}</span>{s.app && <span className="badge info">{s.app}</span>}<b>{s.title}</b></div>
        {s.detail && <p style={{ whiteSpace: 'pre-wrap', marginBottom: 6 }}>{s.detail}</p>}
        <div className="muted" style={{ fontSize: '.8rem' }}>{when(s.createdAt)}{s.note ? ` · note: ${s.note}` : ''}</div>
        <div className="row" style={{ gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
          {s.screenshot && <button className="ghost small" onClick={() => open(s.screenshot!)}>🖼️ Screenshot</button>}
          {s.status === 'pending' && <><button className="primary small" onClick={() => decide(s, 'approved')}>✅ Approve</button><button className="ghost small" onClick={() => decide(s, 'rejected')}>❌ Reject</button></>}
          {s.status === 'approved' && <button className="ghost small" onClick={() => decide(s, 'added')}>Mark as added to the task list</button>}
        </div></div>)}
    {shot && <div className="overlay" onClick={() => { URL.revokeObjectURL(shot); setShot(null); }}><img src={shot} alt="Tester screenshot" style={{ maxWidth: '95vw', maxHeight: '90vh', margin: '5vh auto', display: 'block', borderRadius: 8 }} /></div>}
  </>);
}
