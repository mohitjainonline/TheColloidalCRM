'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, errText } from '../../../lib/api';
import { Empty, NeedsApp, PageHead, useToast, useWorkspace } from '../../ui';

type Conv = { id: string; contact_address: string; business_name: string | null; last_message_at: string | null; window_open: boolean };
type Msg = { id: string; direction: 'in' | 'out'; body: string | null; status: string; error: string | null; created_at: string };
const WHY: Record<string, string> = { outside_24h_window_template_required: 'Not sent: more than 24 hours since the customer wrote (WhatsApp rules).', customer_opted_out: 'Not sent: the customer asked to stop messages.', connection_disconnected: 'Not sent: WhatsApp is disconnected.' };

function Inner() {
  const toast = useToast(); const { plugins } = useWorkspace();
  const [convs, setConvs] = useState<Conv[] | null>(null);
  const [cur, setCur] = useState<Conv | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState(''); const [busy, setBusy] = useState(false);
  const needsSetup = plugins.find((p) => p.slug === 'whatsapp')?.needsSetup;
  const loadList = useCallback(() => api('/v1/conversations?limit=100').then((r) => setConvs(r.data)).catch((e) => { setConvs([]); toast(errText(e), true); }), [toast]);
  useEffect(() => { void loadList(); const t = setInterval(loadList, 15000); return () => clearInterval(t); }, [loadList]);
  const loadMsgs = useCallback((id: string) => api(`/v1/conversations/${id}/messages`).then((r) => setMsgs(r.data)).catch(() => {}), []);
  useEffect(() => { if (!cur) return; void loadMsgs(cur.id); const t = setInterval(() => loadMsgs(cur.id), 8000); return () => clearInterval(t); }, [cur, loadMsgs]);

  async function send(e: FormEvent) {
    e.preventDefault(); if (!cur || !text.trim()) return; setBusy(true);
    try { await api(`/v1/conversations/${cur.id}/messages`, { body: { text: text.trim() } }); setText(''); await loadMsgs(cur.id); }
    catch (x) { toast(errText(x), true); } finally { setBusy(false); }
  }
  if (convs === null) return <p className="muted">Loading…</p>;
  if (needsSetup) return <div className="card"><Empty icon="💬" title="Connect your WhatsApp number" text="Chats appear here once your WhatsApp Business number is connected." action={<a href="/app/apps" className="primary" style={{ textDecoration: 'none', padding: '10px 18px', borderRadius: 9 }}>Finish setup</a>} /></div>;
  if (convs.length === 0) return <div className="card"><Empty icon="💬" title="No chats yet" text="When a customer messages your WhatsApp Business number, the conversation shows up here and you can reply." /></div>;
  return (
    <div className="chat">
      <div className="card list" style={{ padding: 8 }}>
        {convs.map((c) => <div key={c.id} className={`conv ${cur?.id === c.id ? 'on' : ''}`} onClick={() => setCur(c)}><b>{c.business_name ?? c.contact_address}</b><div className="muted" style={{ fontSize: '.85rem' }}>{c.business_name ? c.contact_address : 'Not a customer yet'}</div></div>)}
      </div>
      <div className="card" style={{ display: 'flex', flexDirection: 'column' }}>
        {!cur ? <p className="muted">Choose a chat on the left.</p> : <>
          <b style={{ marginBottom: 8 }}>{cur.business_name ?? cur.contact_address}</b>
          <div className="bubbles">{msgs.map((m) => <div key={m.id} className={`bubble ${m.direction}`}>{m.body}<div className="muted" style={{ fontSize: '.75rem' }}>{new Date(m.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}{m.direction === 'out' ? ` · ${m.status}` : ''}</div>{m.error && <div className="err" style={{ fontSize: '.8rem', margin: 0 }}>{WHY[m.error] ?? 'Could not be sent'}</div>}</div>)}</div>
          {cur.window_open ? <form className="row" onSubmit={send} style={{ marginTop: 10 }}><input style={{ flex: 1 }} placeholder="Type a reply…" value={text} onChange={(e) => setText(e.target.value)} /><button className="primary" disabled={busy || !text.trim()}>Send</button></form>
            : <div className="notice warn" style={{ marginTop: 10 }}>The customer has not written in the last 24 hours, so WhatsApp does not allow a free-form reply yet.</div>}
        </>}
      </div>
    </div>);
}
export default function Chats() { return (<><PageHead title="WhatsApp chats" sub="Customers who message your business number." /><NeedsApp slug="whatsapp"><Inner /></NeedsApp></>); }
