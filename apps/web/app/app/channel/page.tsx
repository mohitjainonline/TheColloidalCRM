'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, can, errText } from '../../../lib/api';
import { Empty, PageHead, useToast } from '../../ui';

/**
 * N9b External chats: conversations that came in through the business's own messaging tool (External channel). A reply is
 * sent to that tool as a signed webhook; its status (sent / delivered / read / failed) comes back from the tool.
 * Who sees what (N1b): unknown contacts are seen by everyone with comms.read; a customer's chat only by who sees that customer.
 */
interface Thread { id: string; channelName: string; contactId: string; contactName: string | null; phone: string | null; customerId: string | null; leadId: string | null; lastAt: string; unread: number; lastText: string | null }
interface Msg { id: string; direction: 'in' | 'out'; text: string; status: string; error: string | null; createdAt: string }
const TICK: Record<string, string> = { queued: '🕓', sent: '✓', delivered: '✓✓', read: '✓✓ read', failed: '⚠ failed', received: '' };

export default function ExternalChats() {
  const toast = useToast();
  const [threads, setThreads] = useState<Thread[] | null>(null);
  const [open, setOpen] = useState<Thread | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState(''); const [busy, setBusy] = useState(false);
  const loadThreads = useCallback(() => { api('/v1/channel-threads').then((r) => setThreads(r.data)).catch((e) => { setThreads([]); toast(errText(e), true); }); }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  const loadMsgs = useCallback((t: Thread) => { api(`/v1/channel-threads/${t.id}/messages`).then((r) => setMsgs(r.data)).catch((e) => toast(errText(e), true)); }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(loadThreads, [loadThreads]);
  useEffect(() => {
    if (!open) return;
    loadMsgs(open);
    const t = setInterval(() => loadMsgs(open), 10_000);
    return () => clearInterval(t);
  }, [open, loadMsgs]);
  const send = async (e: FormEvent) => {
    e.preventDefault(); if (!open || !text.trim()) return;
    setBusy(true);
    try { await api(`/v1/channel-threads/${open.id}/reply`, { body: { text } }); setText(''); loadMsgs(open); loadThreads(); }
    catch (x) { toast(errText(x), true); } finally { setBusy(false); }
  };
  const who = (t: Thread) => t.contactName ?? t.phone ?? t.contactId;
  return (<>
    <PageHead title="External chats" sub="Messages from your own messaging tool (Settings → API → External channel)" />
    {threads && !threads.length ? <Empty icon="📨" title="No chats yet" text="When your messaging tool sends messages to One, they show here." /> :
      <div className="row" style={{ alignItems: 'flex-start', gap: 16 }}>
        <div className="panel" style={{ flex: '0 0 300px', maxHeight: '70vh', overflow: 'auto', padding: 0 }}>
          {(threads ?? []).map((t) => <button key={t.id} className="ghost" onClick={() => setOpen(t)}
            style={{ display: 'block', width: '100%', textAlign: 'left', padding: 10, borderRadius: 0, borderBottom: '1px solid var(--line)', background: open?.id === t.id ? 'var(--soft, #f4f4f5)' : undefined }}>
            <b>{who(t)}</b>{t.unread > 0 && <span className="badge info" style={{ marginLeft: 6 }}>{t.unread}</span>}
            <div className="muted" style={{ fontSize: '.8rem' }}>{t.channelName} · {new Date(t.lastAt).toLocaleString('en-IN')}{t.customerId ? ' · customer' : t.leadId ? ' · lead' : ''}</div>
            <div className="muted" style={{ fontSize: '.85rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t.lastText}</div>
          </button>)}
        </div>
        <div className="panel" style={{ flex: 1, minWidth: 0 }}>
          {!open ? <p className="muted">Choose a chat.</p> : <>
            <h3 style={{ marginTop: 0 }}>{who(open)} <span className="muted" style={{ fontSize: '.85rem' }}>{open.phone ?? ''} · {open.channelName}</span></h3>
            <div style={{ maxHeight: '52vh', overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
              {msgs.map((m) => <div key={m.id} style={{ alignSelf: m.direction === 'in' ? 'flex-start' : 'flex-end', maxWidth: '75%', padding: '6px 10px', borderRadius: 10,
                background: m.direction === 'in' ? 'var(--soft, #f4f4f5)' : '#dcf8c6', whiteSpace: 'pre-wrap' }}>
                {m.text}<div className="muted" style={{ fontSize: '.7rem', textAlign: 'right' }}>{new Date(m.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })} {TICK[m.status] ?? m.status}{m.error ? ` (${m.error})` : ''}</div>
              </div>)}
            </div>
            {can('comms.send') && <form onSubmit={send} className="row" style={{ marginTop: 10 }}>
              <input value={text} maxLength={4000} placeholder="Type a reply…" onChange={(e) => setText(e.target.value)} />
              <button className="primary" disabled={busy || !text.trim()}>{busy ? 'Sending…' : 'Send'}</button>
            </form>}
          </>}
        </div>
      </div>}
  </>);
}
