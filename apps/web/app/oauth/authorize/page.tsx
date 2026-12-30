'use client';
import { useEffect, useState } from 'react';
import { api, errText, getSession } from '../../../lib/api';

/**
 * N8 One MCP server: the OAuth consent screen. An AI app (Claude, ChatGPT …) sends the person here; signed in, they see
 * "Allow <app> to use One as <you> in <business>", pick what it may do, and press Allow (or Deny). One then sends the
 * browser back to the AI app with a one-time code (PKCE). Not signed in → login, then back here.
 */
type Info = { client: { name: string; uri: string | null; redirectHost: string }; user: string; business: string; requested: string[]; scopes: { scope: string; text: string }[]; allowed: boolean };

export default function Authorize() {
  const [q, setQ] = useState<URLSearchParams | null>(null);
  const [info, setInfo] = useState<Info | null>(null); const [pick, setPick] = useState<string[]>([]);
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => {
    const p = new URLSearchParams(window.location.search); setQ(p);
    if (!getSession()) { window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`; return; }
    if (p.get('response_type') !== 'code' || p.get('code_challenge_method') !== 'S256' || !p.get('code_challenge')) { setErr('This AI app sent an incomplete request (it must use OAuth with PKCE S256).'); return; }
    const qs = new URLSearchParams({ client_id: p.get('client_id') ?? '', redirect_uri: p.get('redirect_uri') ?? '', ...(p.get('scope') ? { scope: p.get('scope')! } : {}), ...(p.get('resource') ? { resource: p.get('resource')! } : {}) });
    api(`/v1/oauth/authorize-info?${qs}`).then((r: Info) => { setInfo(r); setPick(r.requested); }).catch((e) => setErr(errText(e)));
  }, []);
  const decide = async (decision: 'allow' | 'deny') => {
    if (!q) return; setBusy(true); setErr('');
    try {
      const r = await api('/v1/oauth/authorize', { body: { clientId: q.get('client_id'), redirectUri: q.get('redirect_uri'), codeChallenge: q.get('code_challenge'), codeChallengeMethod: 'S256',
        scopes: pick, decision, ...(q.get('state') ? { state: q.get('state') } : {}), ...(q.get('resource') ? { resource: q.get('resource') } : {}) } });
      window.location.href = r.redirect;
    } catch (e) { setErr(errText(e)); setBusy(false); }
  };
  return (<main style={{ maxWidth: 520, margin: '48px auto', padding: 16 }}>
    <div className="card">
      {err && <div className="err">{err}</div>}
      {!info && !err && <p className="muted">Loading…</p>}
      {info && <>
        <h2 style={{ marginTop: 0 }}>Allow {info.client.name} to use One?</h2>
        <p>It will act <b>as {info.user}</b> in <b>{info.business}</b>: only what you can do and see in One. After you allow, you go back to <b>{info.client.redirectHost}</b>.</p>
        {!info.allowed && <div className="err">AI or connected AI apps are turned off for this business (Settings → AI).</div>}
        <p style={{ marginBottom: 4 }}><b>It may:</b></p>
        {info.scopes.map((s) => <label key={s.scope} style={{ display: 'block', margin: '6px 0' }}>
          <input type="checkbox" checked={pick.includes(s.scope)} onChange={(e) => setPick(e.target.checked ? [...pick, s.scope] : pick.filter((x) => x !== s.scope))} /> {s.text}</label>)}
        <p className="muted">It can never change roles, billing, API keys, passwords or your team, delete the business or move your data. Money, messages to many people, exports and deletes wait for your approval in One. You can disconnect it any time in Settings → AI.</p>
        <p className="row"><button className="primary" disabled={busy || !pick.length || !info.allowed} onClick={() => void decide('allow')}>Allow</button>
          <button className="ghost" disabled={busy} onClick={() => void decide('deny')}>Deny</button></p>
      </>}
    </div>
  </main>);
}
