'use client';
import { useEffect, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { api, errText } from '../../lib/api';
import { Modal, useToast } from '../ui';

/**
 * N11: "Feedback" in the top bar of every page. A bug, an idea or a question for the One team. One adds the page (without
 * its address's query), the app and the browser by itself — nothing of the business's data. While typing, ideas other
 * businesses already asked for (on the board) show up, to give them a +1 instead of a new ticket.
 */
export const TYPES = [['bug', '🐞', 'Something broke', 'Kuch toota'], ['idea', '💡', 'An idea', 'Sujhaav'], ['question', '❓', 'A question', 'Sawaal']] as const;
type Alike = { id: string; title: string; status: string; votes: number; voted: boolean; where: 'board' | 'yours' };
const MAX = 1_500_000;

export function FeedbackButton({ label }: { label?: boolean } = {}) {
  const [open, setOpen] = useState(false);
  return (<>
    <button className={`ghost small fb-btn${label ? ' always' : ''}`} onClick={() => setOpen(true)} aria-label="Feedback" title="Feedback: a bug, an idea or a question">💬<span className="fb-label"> Feedback</span></button>
    {open && <FeedbackForm onClose={() => setOpen(false)} />}
  </>);
}

function FeedbackForm({ onClose }: { onClose: () => void }) {
  const path = usePathname(); const router = useRouter(); const toast = useToast();
  const [type, setType] = useState<'bug' | 'idea' | 'question'>('bug');
  const [title, setTitle] = useState(''); const [detail, setDetail] = useState('');
  const [shot, setShot] = useState<string | null>(null); const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const [alike, setAlike] = useState<Alike[]>([]);
  const file = useRef<HTMLInputElement>(null);
  const app = /^\/app\/x\/([a-z][a-z0-9-]+)/.exec(path)?.[1];
  useEffect(() => {
    const q = `${title} ${type === 'idea' ? detail : ''}`.trim();
    if (q.length < 6) { setAlike([]); return; }
    const t = setTimeout(() => { api<{ data: Alike[] }>(`/v1/feedback/similar?q=${encodeURIComponent(q.slice(0, 500))}`).then((r) => setAlike(r.data)).catch(() => {}); }, 400);
    return () => clearTimeout(t);
  }, [title, detail, type]);

  function pickFile(f: File | undefined) {
    if (!f) return;
    if (!/^image\/(png|jpeg|webp)$/.test(f.type)) { setErr('Choose a PNG, JPEG or WebP picture.'); return; }
    if (f.size > MAX) { setErr('The picture is too big (1.5 MB at most).'); return; }
    const r = new FileReader(); r.onload = () => setShot(String(r.result)); r.readAsDataURL(f);
  }
  /** The browser's own screen picker; the person chooses what to share. One frame becomes a JPEG; nothing is recorded. */
  async function capture() {
    setErr('');
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const v = document.createElement('video'); v.srcObject = stream; await v.play();
      await new Promise((r) => setTimeout(r, 300));
      const scale = Math.min(1, 1600 / v.videoWidth);
      const c = document.createElement('canvas'); c.width = Math.round(v.videoWidth * scale); c.height = Math.round(v.videoHeight * scale);
      c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
      stream.getTracks().forEach((t) => t.stop());
      let q = 0.8; let url = c.toDataURL('image/jpeg', q);
      while (url.length * 0.75 > MAX && q > 0.3) { q -= 0.15; url = c.toDataURL('image/jpeg', q); }
      setShot(url);
    } catch { setErr('The screenshot was not taken. You can choose a picture instead.'); }
  }
  async function vote(a: Alike) {
    try { await api(`/v1/feedback/${a.id}/vote`, { method: a.voted ? 'DELETE' : 'POST' }); setAlike(alike.map((x) => (x.id === a.id ? { ...x, voted: !a.voted, votes: x.votes + (a.voted ? -1 : 1) } : x))); }
    catch (e) { setErr(errText(e)); }
  }
  async function send() {
    setErr(''); setBusy(true);
    try {
      const t = await api<{ id: string }>('/v1/feedback', { body: { type, title, ...(detail.trim() ? { detail } : {}), page: path, ...(app ? { app } : {}), browser: navigator.userAgent, ...(shot ? { screenshot: shot } : {}) } });
      toast('Thank you! The One team will see it. You can follow it in My tickets.');
      onClose(); router.push(`/app/feedback?t=${t.id}`);
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  }
  return (
    <Modal title="Feedback for the One team" onClose={onClose} footer={<><button className="ghost" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || title.trim().length < 3} onClick={send}>{busy ? 'Sending…' : 'Send'}</button></>}>
      <div className="fb-types" role="radiogroup" aria-label="What is it?">
        {TYPES.map(([k, icon, label, hi]) => <button key={k} role="radio" aria-checked={type === k} className={type === k ? 'primary' : 'ghost'} onClick={() => setType(k)}>{icon} {label}<span className="muted fb-hi"> · {hi}</span></button>)}
      </div>
      <label className="fb-field">Title<input value={title} maxLength={140} onChange={(e) => setTitle(e.target.value)} placeholder={type === 'bug' ? 'e.g. The invoice PDF does not open' : type === 'idea' ? 'e.g. Send invoices to Tally' : 'e.g. How do I add a second UPI ID?'} autoFocus /></label>
      {alike.length > 0 && <div className="fb-alike"><div className="muted" style={{ fontSize: '.85rem' }}>Already asked? Give it a +1 instead of a new ticket:</div>
        {alike.map((a) => <div key={a.id} className="row" style={{ gap: 8, alignItems: 'center', marginTop: 6 }}>
          <span style={{ flex: 1 }}>{a.title} <span className="badge">{a.status.replace('_', ' ')}</span>{a.where === 'yours' && <span className="badge info">your business</span>}</span>
          {a.where === 'board' && <button className={a.voted ? 'primary small' : 'ghost small'} onClick={() => vote(a)}>+1 · {a.votes}</button>}
        </div>)}</div>}
      <label className="fb-field">Details <span className="muted">(optional)</span><textarea rows={4} maxLength={5000} value={detail} onChange={(e) => setDetail(e.target.value)} placeholder={type === 'bug' ? 'What did you do, what happened, what did you expect?' : 'Tell us more'} /></label>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        {typeof navigator !== 'undefined' && navigator.mediaDevices && 'getDisplayMedia' in navigator.mediaDevices && <button className="ghost small" onClick={capture}>📸 Take a screenshot</button>}
        <button className="ghost small" onClick={() => file.current?.click()}>🖼️ Choose a picture</button>
        <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => pickFile(e.target.files?.[0])} />
        {shot && <><img src={shot} alt="Screenshot to send" className="fb-thumb" /><button className="ghost small" onClick={() => setShot(null)}>Remove</button></>}
      </div>
      <p className="muted" style={{ fontSize: '.8rem', marginBottom: 0 }}>One adds this page ({path}){app ? `, the app (${app})` : ''} and your browser, so we can find the problem. Nothing of your business data is sent.</p>
      {err && <div className="err">{err}</div>}
    </Modal>
  );
}
