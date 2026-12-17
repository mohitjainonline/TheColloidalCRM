'use client';
import { useEffect, useState } from 'react';
import { errText } from '../../../lib/api';
import { adminApi, bytes, when } from '../../../lib/admin';

type Run = { set: string; startedAt: string; finishedAt: string | null; ok: boolean | null; files: { name: string; bytes: number }[] | null; error: string | null; trigger: string };
type Status = { available: boolean; connection: null | { folderUrl: string | null; status: string; error: string | null; connectedAt: string };
  prepared: { date: string; files: { name: string; bytes: number }[] } | null; lastUpload: Run | null; copiesKept: number; keep: number; requestedAt: string | null; runs: Run[] };

/** N13: encrypted off-server backups in the owner's Google Drive. */
export default function Backups() {
  const [s, setS] = useState<Status | null>(null); const [err, setErr] = useState(''); const [note, setNote] = useState(''); const [busy, setBusy] = useState(false);
  const load = () => adminApi<Status>('/v1/admin/backups').then(setS).catch((e) => setErr(errText(e)));
  useEffect(() => {
    load();
    const q = new URLSearchParams(window.location.search);
    if (q.get('drive') === 'connected') setNote('Google Drive connected. The newest encrypted backup goes there within a few minutes.');
    if (q.get('drive') === 'error') setErr(q.get('reason') === 'access_denied' ? 'You did not allow access in Google.' : `Google Drive could not be connected (${q.get('reason') ?? 'error'}).`);
    if (q.get('drive')) window.history.replaceState(null, '', '/admin/backups');
  }, []);
  async function connect() { setErr(''); try { const r = await adminApi<{ url: string }>('/v1/admin/backups/drive', { method: 'POST' }); window.location.href = r.url; } catch (e) { setErr(errText(e)); } }
  async function now() {
    setErr(''); setNote(''); setBusy(true);
    try { const r = await adminApi<{ uploaded: string | null; error: string | null }>('/v1/admin/backups/run', { method: 'POST' });
      setNote(r.uploaded ? `Sent the backup of ${r.uploaded} to Google Drive. A fresh one is being made on the server and follows in about 5–10 minutes.` : r.error ? `Upload failed (${r.error}).` : 'A fresh encrypted backup is being made on the server; it goes to Google Drive in about 5–10 minutes.');
      load();
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  }
  async function disconnect() { if (!confirm('Stop sending backups to this Google Drive? The copies already there stay.')) return; await adminApi('/v1/admin/backups/drive', { method: 'DELETE' }).catch((e) => setErr(errText(e))); load(); }
  if (!s) return err ? <div className="err">{err}</div> : <p className="muted">Loading…</p>;
  const c = s.connection;
  return (<>
    <h1 style={{ marginTop: 0 }}>Backups</h1>
    <div className="notice"><b>How it works:</b> every night the server backs up the database. Every Sunday (and when you press the button) the server
      <b> encrypts</b> the newest backup with the backup passphrase (GPG AES-256) and One sends the encrypted files to the folder
      <b> "One Backups (encrypted)"</b> in your Google Drive. The newest {s.keep} weeks stay there; older ones go to the Drive trash.
      Without the passphrase nobody can read them, not even Google. The passphrase never leaves the server: keep your own copy safe.</div>
    {note && <div className="ok">{note}</div>}{err && <div className="err">{err}</div>}
    {!s.available && <div className="err">Google sign-in is not set up on this server.</div>}
    <div className="card" style={{ marginTop: 12 }}>
      {c ? <>
        <p><b>Google Drive:</b> <span className={`badge ${c.status === 'connected' ? 'ok' : 'warn'}`}>{c.status}</span> since {when(c.connectedAt)} {c.folderUrl && <> · <a href={c.folderUrl} target="_blank" rel="noreferrer">Open the folder ↗</a></>}</p>
        {c.error && <div className="err">{c.error}</div>}
        <p>Last upload: <b>{s.lastUpload ? `${s.lastUpload.set} (${when(s.lastUpload.finishedAt)})` : 'not yet'}</b> · copies kept: {s.copiesKept} of {s.keep}</p>
        <p>Newest encrypted set on the server: {s.prepared ? `${s.prepared.date} · ${s.prepared.files.map((f) => bytes(f.bytes)).join(' + ')}` : 'none yet'}{s.requestedAt && <span className="muted"> · fresh one asked {when(s.requestedAt)}</span>}</p>
        <p><button className="primary" disabled={busy} onClick={now}>{busy ? 'Sending…' : 'Send a backup now'}</button>{' '}<button className="ghost" onClick={connect}>Connect another Google account</button>{' '}<button className="ghost" onClick={disconnect}>Disconnect</button></p>
      </> : <>
        <p>Connect <b>your own Google account</b>. One asks only for <i>drive.file</i>: it can see just the backup folder it creates, nothing else in your Drive.</p>
        <p><button className="primary" disabled={!s.available} onClick={connect}>Connect Google Drive</button></p>
      </>}
    </div>
    <h3>Restore (if the server is lost)</h3>
    <ol>
      <li>Download the newest <code>one-backup-&lt;date&gt;.tar.gpg</code> and <code>one-secrets-&lt;date&gt;.tar.gpg</code> from the Drive folder.</li>
      <li>On the new server: <code>gpg -d --batch --passphrase-file &lt;passphrase file&gt; one-backup-&lt;date&gt;.tar.gpg | tar -x</code> (and the same for the secrets file).</li>
      <li>Put the secrets back (<code>/data/crm.env</code>), then <code>deploy/restore.sh &lt;the extracted folder&gt;</code>. Details: docs/admin.md.</li>
    </ol>
    <h3>Recent uploads</h3>
    <div className="card tablewrap" style={{ padding: 0 }}><table><thead><tr><th>Set</th><th>When</th><th>How</th><th>Result</th><th>Size</th></tr></thead>
      <tbody>{s.runs.map((r, i) => <tr key={i}><td>{r.set}</td><td>{when(r.startedAt)}</td><td>{r.trigger === 'button' ? 'button' : 'weekly'}</td>
        <td><span className={`badge ${r.ok ? 'ok' : r.ok === false ? 'warn' : ''}`}>{r.ok ? 'sent' : r.ok === false ? `failed${r.error ? ` (${r.error})` : ''}` : 'sending'}</span></td>
        <td>{r.files ? bytes(r.files.reduce((a, f) => a + f.bytes, 0)) : '—'}</td></tr>)}</tbody></table>
      {s.runs.length === 0 && <p className="muted" style={{ padding: 12 }}>Nothing sent yet.</p>}</div>
  </>);
}
