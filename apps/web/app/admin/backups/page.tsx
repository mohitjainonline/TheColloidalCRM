'use client';
import { useEffect, useState } from 'react';
import { errText } from '../../../lib/api';
import { adminApi, bytes, when } from '../../../lib/admin';

type File = { name: string; bytes: number };
type Run = { kind: 'backup' | 'archive' | 'logs'; set: string; startedAt: string; finishedAt: string | null; ok: boolean | null; files: File[] | null; error: string | null; trigger: string };
type Last = { set: string; finishedAt: string; files: File[] | null } | null;
type Status = { available: boolean; connection: null | { folderUrl: string | null; logsFolderUrl: string | null; status: string; error: string | null; connectedAt: string };
  schedule: string; prepared: { date: string; files: File[] } | null; lastUpload: Last; copiesKept: number; keep: number; requestedAt: string | null;
  archive: { prepared: File | null; lastUpload: Last; requestedAt: string | null };
  logs: { prepared: File | null; lastUpload: Last; lastFailure: { error: string; at: string } | null; daysKept: number; keep: number }; runs: Run[] };

const KIND: Record<Run['kind'], string> = { backup: 'Daily backup', archive: 'Old backups archive', logs: 'Logs' };

/** N13: encrypted off-server backups and logs in the owner's Google Drive. */
export default function Backups() {
  const [s, setS] = useState<Status | null>(null); const [err, setErr] = useState(''); const [note, setNote] = useState(''); const [busy, setBusy] = useState('');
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
    setErr(''); setNote(''); setBusy('now');
    try { const r = await adminApi<{ uploaded: string | null; logs: string[]; error: string | null }>('/v1/admin/backups/run', { method: 'POST' });
      setNote(r.uploaded ? `Sent the backup of ${r.uploaded} to Google Drive. A fresh one is being made on the server and follows in about 5–10 minutes.` : r.error ? `Upload failed (${r.error}).` : 'A fresh encrypted backup is being made on the server; it goes to Google Drive in about 5–10 minutes.');
      load();
    } catch (e) { setErr(errText(e)); } finally { setBusy(''); }
  }
  async function archive() {
    if (!confirm('Make one encrypted archive of every database backup still on the server and send it to Google Drive?')) return;
    setErr(''); setNote(''); setBusy('archive');
    try { await adminApi('/v1/admin/backups/archive', { method: 'POST' }); setNote('The server is making the encrypted archive; it goes to Google Drive in about 5–10 minutes.'); load(); }
    catch (e) { setErr(errText(e)); } finally { setBusy(''); }
  }
  async function disconnect() { if (!confirm('Stop sending backups and logs to this Google Drive? The copies already there stay.')) return; await adminApi('/v1/admin/backups/drive', { method: 'DELETE' }).catch((e) => setErr(errText(e))); load(); }
  if (!s) return err ? <div className="err">{err}</div> : <p className="muted">Loading…</p>;
  const c = s.connection;
  const size = (l: Last) => (l?.files ? ` · ${bytes(l.files.reduce((a, f) => a + f.bytes, 0))}` : '');
  return (<>
    <h1 style={{ marginTop: 0 }}>Backups</h1>
    <div className="notice"><b>How it works:</b> every night the server backs up the database. <b>Every day</b> after that the server
      <b> encrypts</b> the newest backup with the backup passphrase (GPG AES-256) and One sends it to <b>"One Backups (encrypted)"</b> in your
      Google Drive; the newest {s.keep} days stay, older ones go to the Drive trash. The day&apos;s container logs are cleaned first (links&apos; query
      parts, tokens, keys, e-mail addresses and phone numbers are cut), encrypted the same way and sent to <b>"One Logs (encrypted)"</b>; {s.logs.keep} days stay.
      Without the passphrase nobody can read them, not even Google. The passphrase never leaves the server: keep your own copy safe.</div>
    {note && <div className="ok">{note}</div>}{err && <div className="err">{err}</div>}
    {!s.available && <div className="err">Google sign-in is not set up on this server.</div>}
    <div className="card" style={{ marginTop: 12 }}>
      {c ? <>
        <p><b>Google Drive:</b> <span className={`badge ${c.status === 'connected' ? 'ok' : 'warn'}`}>{c.status}</span> since {when(c.connectedAt)}
          {c.folderUrl && <> · <a href={c.folderUrl} target="_blank" rel="noreferrer">Backups folder ↗</a></>}
          {c.logsFolderUrl && <> · <a href={c.logsFolderUrl} target="_blank" rel="noreferrer">Logs folder ↗</a></>}</p>
        {c.error && <div className="err">{c.error}</div>}
        <div className="tablewrap"><table><thead><tr><th>What</th><th>How often</th><th>Last sent</th><th>Kept on Drive</th><th>Ready on the server</th></tr></thead><tbody>
          <tr><td><b>Database backup</b></td><td>daily</td><td>{s.lastUpload ? `${s.lastUpload.set} (${when(s.lastUpload.finishedAt)})${size(s.lastUpload)}` : 'not yet'}</td>
            <td>{s.copiesKept} of {s.keep} days</td><td>{s.prepared ? `${s.prepared.date} · ${s.prepared.files.map((f) => bytes(f.bytes)).join(' + ')}` : 'none yet'}{s.requestedAt && <span className="muted"> · fresh one asked {when(s.requestedAt)}</span>}</td></tr>
          <tr><td><b>Logs</b></td><td>daily</td><td>{s.logs.lastUpload ? `${s.logs.lastUpload.set.replace(/^one-logs-|\.tar\.gz\.gpg$/g, '')} (${when(s.logs.lastUpload.finishedAt)})${size(s.logs.lastUpload)}` : 'not yet'}
            {s.logs.lastFailure && <div className="err">last failure: {s.logs.lastFailure.error} ({when(s.logs.lastFailure.at)})</div>}</td>
            <td>{s.logs.daysKept} of {s.logs.keep} days</td><td>{s.logs.prepared ? `${s.logs.prepared.name.replace(/^one-logs-|\.tar\.gz\.gpg$/g, '')} · ${bytes(s.logs.prepared.bytes)}` : 'none yet'}</td></tr>
          <tr><td><b>Old backups archive</b></td><td>once, when you ask</td><td>{s.archive.lastUpload ? `${when(s.archive.lastUpload.finishedAt)}${size(s.archive.lastUpload)}` : 'not yet'}</td>
            <td>{s.archive.lastUpload ? 'kept (not counted)' : '—'}</td><td>{s.archive.prepared ? bytes(s.archive.prepared.bytes) : 'none'}{s.archive.requestedAt && <span className="muted"> · asked {when(s.archive.requestedAt)}</span>}</td></tr>
        </tbody></table></div>
        <p className="row" style={{ flexWrap: 'wrap', gap: 8 }}><button className="primary" disabled={!!busy} onClick={now}>{busy === 'now' ? 'Sending…' : 'Send a backup now'}</button>
          <button className="ghost" disabled={!!busy} onClick={archive}>{busy === 'archive' ? 'Asking…' : 'Send the old backups (archive)'}</button>
          <button className="ghost" onClick={connect}>Connect another Google account</button><button className="ghost" onClick={disconnect}>Disconnect</button></p>
      </> : <>
        <p>Connect <b>your own Google account</b>. One asks only for <i>drive.file</i>: it can see just the folders it creates, nothing else in your Drive.</p>
        <p><button className="primary" disabled={!s.available} onClick={connect}>Connect Google Drive</button></p>
      </>}
    </div>
    <h3>Restore (if the server is lost)</h3>
    <ol>
      <li>Download the newest <code>one-backup-&lt;date&gt;.tar.gpg</code> and <code>one-secrets-&lt;date&gt;.tar.gpg</code> from the backups folder.</li>
      <li>On the new server: <code>gpg -d --batch --passphrase-file &lt;passphrase file&gt; one-backup-&lt;date&gt;.tar.gpg | tar -x</code> (and the same for the secrets file).</li>
      <li>Put the secrets back (<code>/data/crm.env</code>), then <code>deploy/restore.sh &lt;the extracted folder&gt;</code>. Details: docs/admin.md.</li>
      <li>Logs: <code>gpg -d --batch --passphrase-file &lt;passphrase file&gt; one-logs-&lt;date&gt;.tar.gz.gpg | tar -xz</code> gives one file per container.</li>
    </ol>
    <h3>Recent uploads</h3>
    <div className="card tablewrap" style={{ padding: 0 }}><table><thead><tr><th>What</th><th>Name</th><th>When</th><th>How</th><th>Result</th><th>Size</th></tr></thead>
      <tbody>{s.runs.map((r, i) => <tr key={i}><td>{KIND[r.kind] ?? r.kind}</td><td>{r.set}</td><td>{when(r.startedAt)}</td><td>{r.trigger === 'button' ? 'button' : 'automatic'}</td>
        <td><span className={`badge ${r.ok ? 'ok' : r.ok === false ? 'warn' : ''}`}>{r.ok ? 'sent' : r.ok === false ? `failed${r.error ? ` (${r.error})` : ''}` : 'sending'}</span></td>
        <td>{r.files ? bytes(r.files.reduce((a, f) => a + f.bytes, 0)) : '—'}</td></tr>)}</tbody></table>
      {s.runs.length === 0 && <p className="muted" style={{ padding: 12 }}>Nothing sent yet.</p>}</div>
  </>);
}
