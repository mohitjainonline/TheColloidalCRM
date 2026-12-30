'use client';
import { Fragment, useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, errText } from '../../../lib/api';
import { openProtected } from '../../ui';
import { loadFacebook, type FbConfig } from '../../../lib/facebook';

const origin = () => (typeof window === 'undefined' ? '' : window.location.origin);
function Msg({ err, note }: { err: string; note: string }) { return <>{err && <div className="err">{err}</div>}{note && <div className="ok">{note}</div>}</>; }
function useAct(reload: () => void) {
  const [err, setErr] = useState(''); const [note, setNote] = useState('');
  const act = async (fn: () => Promise<unknown>, ok: string) => { setErr(''); setNote(''); try { await fn(); setNote(ok); reload(); } catch (x) { setErr(errText(x)); } };
  return { err, note, setErr, setNote, act };
}
const copy = (t: string) => { try { navigator.clipboard.writeText(t); } catch { /* http: clipboard may be blocked, user can select the text */ } };

// ---------------------------------------------------------------- AI
const PROVIDERS = [['openai', 'OpenAI'], ['anthropic', 'Anthropic (Claude)'], ['gemini', 'Google Gemini'], ['azure_openai', 'Azure OpenAI']];
/** Models offered after "Connect with OpenRouter" (ids as OpenRouter lists them, checked 2026-12-12; any valid id still works). */
export const OPENROUTER_MODELS: [string, string][] = [
  ['free', 'Free AI models: no cost, 50 questions a day (best to start)'],
  ['anthropic/claude-haiku-5.5', 'Claude Haiku: fast, lowest paid cost'],
  ['google/gemini-3.8-flash', 'Google Gemini Flash'],
  ['openai/gpt-5.6-luna', 'OpenAI GPT Luna'],
  ['anthropic/claude-sonnet-5.5', 'Claude Sonnet: smarter, costs more'],
  ['openrouter/auto', 'Let OpenRouter choose']
];
const OR_KEY = 'one.openrouter';
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** OpenRouter's own window (OAuth PKCE): the subscriber signs in there and presses Allow; One gets a key for their account. */
async function startOpenRouter(model: string) {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  sessionStorage.setItem(OR_KEY, JSON.stringify({ verifier, state, model, at: Date.now() }));
  const q = new URLSearchParams({ callback_url: `${origin()}/app/apps`, code_challenge: challenge, code_challenge_method: 'S256', key_label: 'One', state });
  window.location.href = `https://openrouter.ai/auth?${q}`;
}
/** Back from OpenRouter on /app/apps: swaps the one-time code for the key (on the server) when the state matches. */
export async function finishOpenRouter(): Promise<null | 'connected' | string> {
  const q = new URLSearchParams(window.location.search);
  const code = q.get('code'), state = q.get('state');
  const saved = sessionStorage.getItem(OR_KEY);
  if (!code || !saved) return null;
  sessionStorage.removeItem(OR_KEY);
  window.history.replaceState(null, '', '/app/apps');
  let s: { verifier: string; state: string; model: string; at: number };
  try { s = JSON.parse(saved); } catch { return 'That OpenRouter sign-in could not be finished. Press "Connect with OpenRouter" again.'; }
  if (s.state !== state || Date.now() - s.at > 15 * 60_000) return 'That OpenRouter sign-in expired. Press "Connect with OpenRouter" again.';
  try { await api('/v1/connections/ai/openrouter', { body: { code, codeVerifier: s.verifier, model: s.model } }); return 'connected'; }
  catch (x) { return errText(x); }
}
export function AiPanel({ onChange }: { onChange: () => void }) {
  const [conns, setConns] = useState<any[]>([]); const [status, setStatus] = useState<any>(null);
  const [f, setF] = useState({ provider: 'openai', model: '', apiKey: '', endpoint: '', deployment: '', apiVersion: '' });
  const [orModel, setOrModel] = useState(OPENROUTER_MODELS[0]![0]);
  const load = useCallback(() => {
    api('/v1/connections').then((r) => setConns(r.data.filter((c: any) => c.kind === 'ai' && c.status !== 'disconnected'))).catch(() => {});
    api('/v1/apps/ai/status').then(setStatus).catch(() => {}); onChange();
  }, [onChange]);
  useEffect(() => { load(); }, [load]);
  const { err, note, setErr, setNote, act } = useAct(load);
  async function add(e: FormEvent) {
    e.preventDefault(); setErr(''); setNote('');
    const config: Record<string, string> = { model: f.model, ...(f.provider === 'azure_openai' ? { endpoint: f.endpoint, deployment: f.deployment, apiVersion: f.apiVersion } : {}) };
    await act(async () => { await api('/v1/connections', { body: { kind: 'ai', provider: f.provider, secrets: { apiKey: f.apiKey }, config } }); setF({ ...f, apiKey: '', model: '' }); }, 'Connected. The key is stored encrypted and is never shown again.');
  }
  return (<div>
    <p className="muted">Your own AI account: usage is billed to you by the AI company. One never uses a shared key.</p>
    {status && <div className="panel">{status.configured ? `Active: ${status.provider} / ${status.model}. Last 24h: ${status.last24h.requests} requests, ${status.last24h.tokens} tokens.` : 'No AI provider connected.'}</div>}
    {conns.length > 0 && <div className="panel"><table><thead><tr><th>Provider</th><th>Model</th><th>Role</th><th>Status</th><th></th></tr></thead><tbody>
      {conns.map((c) => <tr key={c.id}><td>{c.provider === 'openrouter' ? 'OpenRouter' : c.provider}</td>
        <td>{c.provider === 'openrouter' ? <select value={c.config.model} onChange={(e) => act(() => api(`/v1/ai/connections/${c.id}`, { method: 'PATCH', body: { model: e.target.value } }), 'Model changed')}>
          {(OPENROUTER_MODELS.some(([v]) => v === c.config.model) ? OPENROUTER_MODELS : [[c.config.model, c.config.model] as [string, string], ...OPENROUTER_MODELS]).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select> : c.config.model}</td>
        <td><select value={c.config.role} onChange={(e) => act(() => api(`/v1/ai/connections/${c.id}`, { method: 'PATCH', body: { role: e.target.value } }), 'Role updated')}><option value="primary">primary</option><option value="fallback">fallback</option><option value="standby">standby</option></select></td>
        <td><span className="badge">{c.status}</span></td>
        <td className="row"><button className="ghost" onClick={() => act(async () => { const r = await api(`/v1/apps/ai/connections/${c.id}/test`, { method: 'POST', body: {} }); if (r && r.ok === false) throw new Error(r.message ?? 'Test failed'); }, 'Test passed')}>Test</button>
          <button className="ghost" onClick={() => confirm('Disconnect and delete the stored key?') && act(() => api(`/v1/connections/${c.id}`, { method: 'DELETE' }), 'Disconnected')}>Disconnect</button></td></tr>)}
    </tbody></table></div>}
    <GeminiFree onDone={load} />
    <div className="panel"><b>2. One button: Connect with OpenRouter</b>
      <div className="notice" style={{ margin: '8px 0' }}>
        <b>What happens:</b> OpenRouter's own page opens. Sign in there (Google works) or make a free account, then press <b>Allow</b>.
        You come back here already connected. You type nothing: no key to copy.
        <ul style={{ margin: '6px 0 0' }}>
          <li><b>Free AI models</b> (the first choice) cost nothing to use: up to 50 questions a day (1000 a day once you have added 10 dollars of credit at OpenRouter one time). OpenRouter may still ask you to add a card or credit when you sign up; if you do not want that, use Google Gemini above. Good to start and for everyday questions. Note: the companies giving free models may keep and use the questions to improve their AI, so for private business data pick a paid model.</li>
          <li>Paid models (Claude, Gemini, OpenAI) are billed by OpenRouter for what you use: add credit at openrouter.ai → Credits (a few paise per answer). You can switch between free and paid later here.</li>
          <li>The key is made for your OpenRouter account and kept encrypted in One; nobody can see it. On the Allow page you can also set a spending limit.</li>
          <li>To stop: press Disconnect here, and delete the "One" key at openrouter.ai → Keys.</li>
        </ul></div>
      <label>Model</label><select value={orModel} onChange={(e) => setOrModel(e.target.value)}>{OPENROUTER_MODELS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
      <p><button className="primary" onClick={() => { setErr(''); startOpenRouter(orModel).catch(() => setErr('This browser could not start the sign-in. Try Chrome.')); }}>Connect with OpenRouter</button></p></div>
    <details className="panel"><summary><b>Advanced: use a key from OpenAI, Claude, Gemini or Azure</b></summary>
    <form onSubmit={add}><p className="muted">For businesses that already have an account with one of these. Copy the API key from that company's website and paste it here.</p>
      <label>Provider</label><select value={f.provider} onChange={(e) => setF({ ...f, provider: e.target.value })}>{PROVIDERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
      <label>Model name (as your provider calls it)</label><input required value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })} />
      {f.provider === 'azure_openai' && <><label>Endpoint (https://&lt;resource&gt;.openai.azure.com)</label><input required style={{ width: '100%' }} value={f.endpoint} onChange={(e) => setF({ ...f, endpoint: e.target.value })} />
        <label>Deployment</label><input required value={f.deployment} onChange={(e) => setF({ ...f, deployment: e.target.value })} /><label>API version (e.g. 2024-10-21)</label><input required value={f.apiVersion} onChange={(e) => setF({ ...f, apiVersion: e.target.value })} /></>}
      <label>API key</label><input required type="password" autoComplete="new-password" data-1p-ignore data-lpignore="true" style={{ width: '100%' }} value={f.apiKey} onChange={(e) => setF({ ...f, apiKey: e.target.value })} />
      <p><button className="primary">Connect</button></p></form></details>
    <Msg err={err} note={note} /></div>);
}

/** Google Gemini's free tier: Google gives each person a free key (no card); the subscriber opens Google's page, copies the
 *  key once and pastes it. One picks the model and tests the key straight away. */
const GEMINI_MODEL = 'gemini-flash-latest';
function GeminiFree({ onDone }: { onDone: () => void }) {
  const [key, setKey] = useState(''); const [busy, setBusy] = useState(false); const [err, setErr] = useState(''); const [note, setNote] = useState('');
  async function connect(e: FormEvent) {
    e.preventDefault(); setErr(''); setNote(''); setBusy(true);
    try {
      const c = await api('/v1/connections', { body: { kind: 'ai', provider: 'gemini', label: 'Google Gemini (free key)', secrets: { apiKey: key.trim() }, config: { model: GEMINI_MODEL } } });
      setKey('');
      const t = await api(`/v1/apps/ai/connections/${c.id}/test`, { method: 'POST', body: {} }).catch((x) => ({ ok: false, message: errText(x) }));
      if (t && t.ok === false) setErr(`Connected, but Google did not answer the test: ${t.message ?? 'check the key'}. Make a new key on Google's page and connect again.`);
      else setNote('Google Gemini connected and tested. The assistant is ready.');
      onDone();
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  return (<form className="panel" onSubmit={connect}><b>1. Free, no card: Google Gemini (recommended to start)</b>
    <div className="notice" style={{ margin: '8px 0' }}>Google gives a free Gemini key to anyone with a Google account (no card). Two steps:
      <ol style={{ margin: '6px 0 0' }}>
        <li>Press <b>Get my free key</b>. Google's page opens: sign in, press <b>Create API key</b> and copy it.</li>
        <li>Paste it below and press <b>Connect</b>. One chooses the model and tests it for you.</li>
      </ol>
      <div className="muted" style={{ marginTop: 6 }}>Google's free tier has daily limits and Google may use the questions to improve its AI; for private data use a paid plan with Google or a paid model.</div></div>
    <p><a className="ghost" href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer" style={{ textDecoration: 'none', padding: '6px 12px', borderRadius: 9, border: '1px solid var(--line)' }}>Get my free key ↗</a></p>
    <label>Paste the key here</label><input required type="password" autoComplete="new-password" data-1p-ignore data-lpignore="true" style={{ width: '100%' }} value={key} onChange={(e) => setKey(e.target.value)} />
    <p><button className="primary" disabled={busy || key.trim().length < 20}>{busy ? 'Connecting…' : 'Connect'}</button></p>
    <Msg err={err} note={note} /></form>);
}

// ---------------------------------------------------------------- WhatsApp
/**
 * Meta's Embedded Signup (P33): Facebook's popup, where the business picks or creates its WhatsApp account and number.
 * The popup reports the chosen ids by postMessage and gives a one-time code; the server checks both with Meta.
 */
type EsConfig = FbConfig;
const fromFacebook = (o: string) => /^https:\/\/([a-z0-9-]+\.)?facebook\.com$/.test(o);
function connectWithFacebook(c: EsConfig): Promise<{ code: string; wabaId: string; phoneNumberId: string; businessId?: string; catalogIds?: string[] }> {
  return loadFacebook(c).then((FB) => new Promise((resolve, reject) => {
    let ids: { wabaId: string; phoneNumberId: string; businessId?: string; catalogIds?: string[] } | null = null; let code: string | null = null; let settled = false;
    const done = (e?: Error) => { if (settled) return; if (e) { settled = true; window.removeEventListener('message', onMsg); reject(e); return; }
      if (ids && code) { settled = true; window.removeEventListener('message', onMsg); resolve({ code, ...ids }); } };
    const onMsg = (ev: MessageEvent) => {
      if (!fromFacebook(ev.origin)) return;
      let d: any; try { d = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data; } catch { return; }
      if (d?.type !== 'WA_EMBEDDED_SIGNUP') return;
      if (String(d.event).startsWith('FINISH') && d.data?.phone_number_id && d.data?.waba_id) {
        // the subscriber's business portfolio and the catalog(s) chosen in the popup (when the configuration asks for catalogs)
        const digits = (v: unknown) => (/^\d{5,25}$/.test(String(v ?? '')) ? String(v) : undefined);
        const catalogIds = Array.isArray(d.data.catalog_ids) ? d.data.catalog_ids.map(digits).filter(Boolean).slice(0, 10) as string[] : [];
        ids = { wabaId: String(d.data.waba_id), phoneNumberId: String(d.data.phone_number_id), ...(digits(d.data.business_id) ? { businessId: digits(d.data.business_id) } : {}), ...(catalogIds.length ? { catalogIds } : {}) };
        done();
      }
      else if (d.event === 'CANCEL') done(new Error('The Facebook window was closed before the number was connected.'));
      else if (d.event === 'ERROR') done(new Error('Facebook reported a problem while connecting. Please try again.'));
    };
    window.addEventListener('message', onMsg);
    FB.login((res: any) => {
      if (res?.authResponse?.code) { code = res.authResponse.code; done(); setTimeout(() => done(new Error('Facebook did not say which number was chosen. Please try again.')), 15_000); }
      else done(new Error('The Facebook window was closed before the number was connected.'));
    }, { config_id: c.configId, response_type: 'code', override_default_response_type: true, extras: { setup: {}, featureType: '', sessionInfoVersion: '3', version: 'v4' } });
  }));
}

export function WhatsAppPanel({ onChange }: { onChange: () => void }) {
  const [es, setEs] = useState<EsConfig>({ available: false });
  const [busy, setBusy] = useState(false);
  useEffect(() => { api('/v1/whatsapp/embedded-signup').then(setEs).catch(() => {}); }, []);
  const [rows, setRows] = useState<any[]>([]);
  const [f, setF] = useState({ phoneNumberId: '', wabaId: '', displayPhone: '', accessToken: '' });
  const load = useCallback(() => { api('/v1/whatsapp/accounts').then((r) => setRows(r.data.filter((x: any) => x.status !== 'disconnected'))).catch(() => {}); onChange(); }, [onChange]);
  useEffect(() => { load(); }, [load]);
  const { err, note, act, setErr, setNote } = useAct(load);
  const add = (e: FormEvent) => { e.preventDefault(); act(async () => { await api('/v1/whatsapp/accounts', { body: { phoneNumberId: f.phoneNumberId, wabaId: f.wabaId, accessToken: f.accessToken, ...(f.displayPhone ? { displayPhone: f.displayPhone } : {}) } }); setF({ phoneNumberId: '', wabaId: '', displayPhone: '', accessToken: '' }); }, 'Connected. The token is stored encrypted and is never shown again.'); };
  const viaFacebook = async () => {
    setBusy(true); setErr(''); setNote('');
    try {
      const out = await api('/v1/whatsapp/embedded-signup', { body: await connectWithFacebook(es) });
      setNote(out.note ?? 'Connected. Your customers can now message this number; chats appear under WhatsApp chats.'); load();
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  const manual = (<form className="panel" onSubmit={add} autoComplete="off"><b>{es.available ? 'Connect by hand' : 'Connect a number'}</b>
      <label>Phone number ID</label><input required pattern="\d{5,20}" inputMode="numeric" autoComplete="off" name="wa-phone-number-id" value={f.phoneNumberId} onChange={(e) => setF({ ...f, phoneNumberId: e.target.value })} />
      <label>WhatsApp Business Account ID</label><input required pattern="\d{5,20}" inputMode="numeric" autoComplete="off" name="wa-business-account-id" value={f.wabaId} onChange={(e) => setF({ ...f, wabaId: e.target.value })} />
      <label>Display number (optional)</label><input autoComplete="off" name="wa-display-number" value={f.displayPhone} onChange={(e) => setF({ ...f, displayPhone: e.target.value })} />
      <label>Access token (system user token)</label><input required type="password" autoComplete="new-password" name="wa-access-token" data-1p-ignore data-lpignore="true" style={{ width: '100%' }} value={f.accessToken} onChange={(e) => setF({ ...f, accessToken: e.target.value })} />
      <p><button className="primary">Connect</button></p></form>);
  return (<div>
    {es.available
      ? <div className="panel"><b>Connect with Facebook</b>
          <p className="muted">A Facebook window opens: log in, choose your business, then pick your WhatsApp number (or add a new one and verify it with the code Meta sends). Nothing to copy.</p>
          <p><button className="primary" disabled={busy} onClick={viaFacebook}>{busy ? 'Waiting for Facebook…' : 'Connect with Facebook'}</button></p></div>
      : <p className="muted">Use your own WhatsApp Business number (Meta Cloud API). In Meta&apos;s webhook settings, set the callback URL to <code>{origin()}/api/webhooks/whatsapp</code>; the verify token and app secret are configured on the server.</p>}
    {rows.length > 0 && <div className="panel"><table><thead><tr><th>Number</th><th>Phone number ID</th><th>WABA</th><th>Status</th><th></th></tr></thead><tbody>
      {rows.map((a) => <tr key={a.id}><td>{a.display_phone ?? '—'}</td><td>{a.phone_number_id}</td><td>{a.waba_id}</td><td><span className="badge">{a.status}</span></td>
        <td><button className="ghost" onClick={() => confirm('Disconnect this number and delete its token?') && act(() => api(`/v1/whatsapp/accounts/${a.id}`, { method: 'DELETE' }), 'Disconnected')}>Disconnect</button></td></tr>)}</tbody></table></div>}
    {es.available ? <details><summary className="muted">Connect by hand instead (advanced: a system user token from Meta Business Settings)</summary>{manual}</details> : manual}
    <Msg err={err} note={note} /></div>);
}

// ---------------------------------------------------------------- Razorpay
export function RazorpayPanel({ onChange }: { onChange: () => void }) {
  const [rows, setRows] = useState<any[]>([]);
  const [f, setF] = useState({ keyId: '', keySecret: '', webhookSecret: '' });
  const load = useCallback(() => { api('/v1/connections').then((r) => setRows(r.data.filter((c: any) => c.kind === 'payment' && c.provider === 'razorpay' && c.status !== 'disconnected'))).catch(() => {}); onChange(); }, [onChange]);
  useEffect(() => { load(); }, [load]);
  const { err, note, act } = useAct(load);
  const add = (e: FormEvent) => { e.preventDefault(); act(async () => { await api('/v1/connections', { body: { kind: 'payment', provider: 'razorpay', secrets: f } }); setF({ keyId: '', keySecret: '', webhookSecret: '' }); }, 'Connected. Now add the webhook URL shown below in your Razorpay dashboard.'); };
  return (<div>
    <p className="muted">Payments go straight to your own Razorpay account. Payments are recorded only when Razorpay confirms them through the webhook.</p>
    {rows.map((c) => <div className="panel" key={c.id}><b>Razorpay</b> <span className="badge">{c.status}</span>
      <p className="muted">Webhook URL for your Razorpay dashboard (events: payment_link.paid, payment.captured):</p>
      <code style={{ wordBreak: 'break-all' }}>{origin()}/api/webhooks/payments/{c.id}</code>
      <p><button className="ghost" onClick={() => confirm('Disconnect Razorpay and delete its keys?') && act(() => api(`/v1/connections/${c.id}`, { method: 'DELETE' }), 'Disconnected')}>Disconnect</button></p></div>)}
    <form className="panel" onSubmit={add}><b>Connect Razorpay</b>
      <label>Key ID</label><input required value={f.keyId} onChange={(e) => setF({ ...f, keyId: e.target.value })} />
      <label>Key secret</label><input required type="password" autoComplete="new-password" data-1p-ignore data-lpignore="true" style={{ width: '100%' }} value={f.keySecret} onChange={(e) => setF({ ...f, keySecret: e.target.value })} />
      <label>Webhook secret (you choose it, and enter the same in Razorpay)</label><input required type="password" autoComplete="new-password" data-1p-ignore data-lpignore="true" style={{ width: '100%' }} value={f.webhookSecret} onChange={(e) => setF({ ...f, webhookSecret: e.target.value })} />
      <p><button className="primary">Connect</button></p></form>
    <Msg err={err} note={note} /></div>);
}

// ---------------------------------------------------------------- Webhooks
export function WebhooksPanel({ onChange }: { onChange: () => void }) {
  const [rows, setRows] = useState<any[]>([]); const [events, setEvents] = useState<string[]>([]);
  const [f, setF] = useState({ url: '', description: '', all: true, picked: [] as string[] });
  const [secret, setSecret] = useState<{ id: string; secret: string } | null>(null);
  const [log, setLog] = useState<{ id: string; rows: any[] } | null>(null);
  const load = useCallback(() => { api('/v1/apps/webhooks/endpoints').then((r) => setRows(r.data)).catch(() => {}); onChange(); }, [onChange]);
  useEffect(() => { load(); api('/v1/apps/webhooks/events').then((r) => setEvents(r.events)).catch(() => {}); }, [load]);
  const { err, note, setErr, act } = useAct(load);
  async function add(e: FormEvent) {
    e.preventDefault(); setErr('');
    await act(async () => {
      const r = await api('/v1/apps/webhooks/endpoints', { body: { url: f.url, ...(f.description ? { description: f.description } : {}), events: f.all ? ['*'] : f.picked } });
      setSecret({ id: r.id, secret: r.secret }); setF({ url: '', description: '', all: true, picked: [] });
    }, 'Endpoint added.');
  }
  const showLog = async (id: string) => { if (log?.id === id) return setLog(null); try { setLog({ id, rows: (await api(`/v1/apps/webhooks/endpoints/${id}/deliveries`)).data }); } catch (x) { setErr(errText(x)); } };
  return (<div>
    <p className="muted">Send signed JSON events to any HTTPS URL: Zapier, Make, n8n, or your own server. That is also the bridge to Zoho, Google Sheets and other tools today.</p>
    {secret && <div className="panel" style={{ border: '2px solid var(--accent)' }}><b>Signing secret (shown only once)</b>
      <p><code style={{ wordBreak: 'break-all' }}>{secret.secret}</code></p>
      <p className="row"><button className="ghost" onClick={() => copy(secret.secret)}>Copy</button><button className="ghost" onClick={() => setSecret(null)}>I have saved it</button></p></div>}
    {rows.length > 0 && <div className="panel"><table><thead><tr><th>URL</th><th>Events</th><th>Health</th><th></th></tr></thead><tbody>
      {rows.map((w) => (<Fragment key={w.id}>
        <tr key={w.id}><td style={{ wordBreak: 'break-all' }}>{w.url}{w.description && <div className="muted">{w.description}</div>}</td><td>{w.events.join(', ')}</td>
          <td>{w.active ? <span className="badge">active</span> : <span className="badge" style={{ color: '#d33' }}>off</span>}{w.consecutive_failures > 0 && <div className="muted">{w.consecutive_failures} failed in a row</div>}{w.pending > 0 && <div className="muted">{w.pending} pending</div>}</td>
          <td className="row">
            <button className="ghost" onClick={() => act(() => api(`/v1/apps/webhooks/endpoints/${w.id}/test`, { method: 'POST', body: {} }), 'Test event queued. Open the log in a few seconds.')}>Test</button>
            <button className="ghost" onClick={() => showLog(w.id)}>Log</button>
            <button className="ghost" onClick={() => act(() => api(`/v1/apps/webhooks/endpoints/${w.id}`, { method: 'PATCH', body: { active: !w.active } }), w.active ? 'Turned off' : 'Turned on')}>{w.active ? 'Turn off' : 'Turn on'}</button>
            <button className="ghost" onClick={() => confirm('Create a new secret? The old one stops working.') && act(async () => { const r = await api(`/v1/apps/webhooks/endpoints/${w.id}/rotate-secret`, { method: 'POST', body: {} }); setSecret({ id: w.id, secret: r.secret }); }, 'New secret created')}>New secret</button>
            <button className="ghost" onClick={() => confirm('Delete this endpoint and its delivery log?') && act(() => api(`/v1/apps/webhooks/endpoints/${w.id}`, { method: 'DELETE' }), 'Deleted')}>Delete</button></td></tr>
        {log?.id === w.id && <tr key={w.id + 'l'}><td colSpan={4}>{!log!.rows.length ? <span className="muted">No deliveries yet.</span> :
          <table><thead><tr><th>When</th><th>Event</th><th>Status</th><th>Tries</th><th>Result</th></tr></thead><tbody>{log!.rows.map((d) => <tr key={d.id}><td>{String(d.created_at).slice(0, 19).replace('T', ' ')}</td><td>{d.event_type}</td><td><span className="badge">{d.status}</span></td><td>{d.attempts}</td><td>{d.error ?? (d.response_status ? `HTTP ${d.response_status}` : '')}</td></tr>)}</tbody></table>}</td></tr>}
      </Fragment>))}</tbody></table></div>}
    <form className="panel" onSubmit={add}><b>Add an endpoint</b>
      <label>HTTPS URL</label><input required type="url" placeholder="https://hooks.zapier.com/…" style={{ width: '100%' }} value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} />
      <label>Note (optional)</label><input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
      <label><input type="checkbox" checked={f.all} onChange={(e) => setF({ ...f, all: e.target.checked })} /> Send every event</label>
      {!f.all && events.map((ev) => <label key={ev}><input type="checkbox" checked={f.picked.includes(ev)} onChange={(e) => setF({ ...f, picked: e.target.checked ? [...f.picked, ev] : f.picked.filter((x) => x !== ev) })} /> {ev}</label>)}
      <p><button className="primary" disabled={!f.all && !f.picked.length}>Add endpoint</button></p></form>
    <details className="panel"><summary>How to verify a delivery</summary>
      <p className="muted">Each request has the headers <code>X-CRM-Event</code>, <code>X-CRM-Delivery</code> and <code>X-CRM-Signature: t=&lt;unix time&gt;,v1=&lt;hex&gt;</code>. Compute HMAC-SHA256 of <code>&lt;t&gt;.&lt;raw request body&gt;</code> with your signing secret and compare it with <code>v1</code>; reject if <code>t</code> is more than 5 minutes old. Reply with any 2xx status. Failures are retried after 1 min, 5 min, 30 min, 2 h and 12 h. An endpoint that fails 30 times in a row is switched off.</p></details>
    <Msg err={err} note={note} /></div>);
}

// ---------------------------------------------------------------- Your database (BYODB, preview)
const STORE_ERR: Record<string, string> = {
  invalid_host: 'Host not allowed (it must be a public address, port 1024 or higher).', unreachable: 'Could not reach the database.',
  tls_failed: 'Secure connection failed.', auth_failed: 'User name or password rejected.', database_missing: 'That database does not exist.', failed: 'Test failed.',
  needs_replica_set: 'This MongoDB is a single server. One needs a replica set (every MongoDB Atlas cluster is one, also the free one; or start your server with --replSet and run rs.initiate() once).'
};
/** The databases a person can type in (D-Any phase 5: SQL Server and MongoDB), with their usual port. */
const ENGINES: { value: string; label: string; port: string }[] = [
  { value: 'postgres', label: 'PostgreSQL', port: '5432' }, { value: 'mysql', label: 'MySQL 8', port: '3306' },
  { value: 'mssql', label: 'SQL Server (2019+, Azure SQL)', port: '1433' }, { value: 'mongodb', label: 'MongoDB (Atlas or replica set)', port: '27017' }
];
const ENGINE_NAME: Record<string, string> = { postgres: 'PostgreSQL', mysql: 'MySQL', mssql: 'SQL Server', mongodb: 'MongoDB', sheets: 'Google Sheet' };
const portOf = (engine: string) => ENGINES.find((e) => e.value === engine)?.port ?? '5432';
const engineOptions = (only?: string[]) => ENGINES.filter((e) => !only || only.includes(e.value)).map((e) => <option key={e.value} value={e.value}>{e.label}</option>);
/** What to type where, per engine (host formats differ: Atlas pastes mongodb+srv://...). */
function EngineHint({ engine }: { engine: string }) {
  if (engine === 'mongodb') return <p className="muted">MongoDB Atlas: Host = <code>mongodb+srv://cluster0.xxxx.mongodb.net</code> (from Connect, without user and password); a database user of the cluster. Your own servers: <code>db1.example.com</code> or <code>db1:27017,db2:27017</code>; they must run as a <b>replica set</b> (transactions need one). Every collection gets the app&apos;s prefix.</p>;
  if (engine === 'mssql') return <p className="muted">SQL Server 2019 or newer, or Azure SQL Database: a SQL login (not a Windows account) that may create tables in this database. The connection is always encrypted; choose &quot;require&quot; for a self-signed certificate.</p>;
  return null;
}
export function DatabasePanel({ onChange }: { onChange: () => void }) {
  const [info, setInfo] = useState<any>(null);
  const [f, setF] = useState({ engine: 'mysql', host: '', port: '3306', database: '', user: '', password: '', tlsMode: 'verify' });
  const [res, setRes] = useState<any>(null);
  const [move, setMove] = useState<any>(null);
  const moveTarget = ['mysql', 'mssql', 'mongodb', 'postgres'].includes(f.engine);
  const load = useCallback(() => {
    api('/v1/data-store').then(setInfo).catch(() => {});
    api('/v1/data-store/move').then((r) => setMove(r.move)).catch(() => {});
    onChange();
  }, [onChange]);
  useEffect(() => { load(); }, [load]);
  // "Move everything" runs in the background: ask how it goes every 2 seconds while it runs
  useEffect(() => {
    if (move?.status !== 'running') return;
    const t = setInterval(() => { api('/v1/data-store/move').then((r) => { setMove(r.move); if (r.move?.status !== 'running') load(); }).catch(() => {}); }, 2000);
    return () => clearInterval(t);
  }, [move?.status, load]);
  const { err, note, setErr, setNote, act } = useAct(load);
  // back from Google (workspace sheet): say how it went
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get('scope') !== 'workspace') return;
    if (q.get('sheet') === 'connected') setNote('Google Sheet connected. All your apps now keep their data there.');
    else if (q.get('sheet') === 'error') setErr(q.get('reason') === 'access_denied' ? 'Google access was not allowed. Try again and allow access.' : 'Connecting the Google Sheet did not work. Try again.');
  }, [setErr, setNote]);
  const payload = () => ({ engine: f.engine, host: f.host, port: Number(f.port), database: f.database, user: f.user, password: f.password, tlsMode: f.tlsMode });
  const runTest = async (e: FormEvent) => { e.preventDefault(); setErr(''); setNote(''); setRes(null); try { setRes(await api('/v1/data-store/test', { body: payload() })); } catch (x) { setErr(errText(x)); } };
  const store = info?.store;
  const hasData = !!info?.hostedHasData;
  // an old workspace (customers / products still in core) moves them into the apps as the first step of the same job
  const canMove = moveTarget && info?.moveAvailable && (hasData || (!!info?.masterDataInCore && f.engine !== 'postgres'));
  const moveBack = () => confirm('Move everything back to One\'s database?\n\nEvery app copies its data from your database into a new database kept by One and checks every table. Your apps pause for this workspace while it runs. Only when every app is checked does your workspace switch. If anything fails, nothing switches. Your database is kept as it is; we do not delete anything.')
    && act(async () => { setMove(await api('/v1/data-store/move-to-hosted', { body: {} })); }, 'Moving back to One… you can watch it here.');
  // offer "Move back to One" first: disconnecting alone leaves the data behind
  const disconnect = () => (info?.moveBackAvailable && confirm('Move your data back to One first?\n\nOK: copy everything from your database into One\'s database, check it, then switch (recommended).\nCancel: disconnect without copying.')) ? moveBack() : confirm('Disconnect your database?\n\nYour apps will stop using it and go back to One\'s database, which does NOT have the data kept in your database. Your apps will look empty (or show the old copy from before your move).\n\nYour data stays in your database; we do not delete it.\n\nPress OK only if you are sure your apps may start empty.')
    && act(() => api('/v1/data-store?confirm=start_empty', { method: 'DELETE' }), 'Disconnected. Your apps now use One\'s database.');
  const target = (m: any) => m.to_hosted ? 'One\'s database' : `${m.host} / ${m.database_name}`;
  const place = store ? (store.engine === 'sheets' ? 'your Google Sheet' : `${ENGINE_NAME[store.engine] ?? store.engine} · ${store.host}${store.engine === 'mongodb' ? '' : `:${store.port}`} / ${store.database_name}`) : 'One\'s database (hosted by us)';
  return (<div>
    <div className="panel" style={{ border: '1px solid var(--muted)' }}>Choose <b>one place</b> for all your business data (customers, products, orders, every app). By default One keeps it for you. You can use your own <b>MySQL 8</b>, <b>PostgreSQL</b>, <b>SQL Server</b>, <b>MongoDB</b> or <b>Google Sheet</b> instead. Your login, subscription and keys always stay with One.</div>
    <div className="panel"><b>Your data is kept in:</b> {place} {store && <span className="badge">{store.status}</span>}</div>
    {move && (move.status === 'running' ? <div className="panel"><b>Moving everything to {target(move)}…</b>
        <p className="muted">Your apps pause while their data is copied and checked. This page updates by itself.</p>
        <MoveParts apps={move.apps} master={move.master} /></div>
      : move.status === 'done' ? <div className="panel ok">Moved everything to {target(move)}: {(move.apps ?? []).reduce((n: number, a: any) => n + (a.rows ?? 0), 0)} records, every table checked. {move.to_hosted ? 'Your own database is kept as it was.' : 'The old copy is kept.'}</div>
      : <div className="panel"><div className="err">Moving to {target(move)} failed. {move.error}</div><MoveParts apps={move.apps} master={move.master} />
          <p className="muted">Nothing was switched. {move.to_hosted ? 'You can start it again.' : 'To try again, use a new empty database (or empty this one).'}</p></div>)}
    {store ? <div className="panel">
      {store.last_error && <p className="err">Last check failed: {STORE_ERR[store.last_error] ?? store.last_error}</p>}
      {store.engine === 'sheets' && <p className="muted">Google Sheet is for small shops: up to {(info.sheetsMaxRowsPerTab ?? 20000).toLocaleString()} rows per table. Above that new records are refused; move to a database before then.</p>}
      <p className="muted">Last checked: {store.last_checked_at ? String(store.last_checked_at).slice(0, 19).replace('T', ' ') : 'never'}{store.engine === 'postgres' ? ` · schema v${store.schema_version} (latest v${info.latestSchemaVersion})` : ''}</p>
      {store.engine === 'postgres' && store.schema_version < info.latestSchemaVersion && <p className="err">Your database needs an upgrade before the CRM can use it.</p>}
      <p className="row">{store.engine === 'postgres' && store.schema_version < info.latestSchemaVersion && <button className="primary" onClick={() => act(() => api('/v1/data-store/upgrade', { method: 'POST', body: {} }), 'Database upgraded')}>Upgrade database</button>}
        {store.engine === 'postgres' && <button className="ghost" onClick={() => act(() => api('/v1/data-store/sync-profile', { method: 'POST', body: {} }), 'Business profile copied to your database')}>Sync business profile</button>}
        <button className="ghost" onClick={() => act(async () => { const r = await api('/v1/data-store/check', { method: 'POST', body: {} }); if (!r.ok) throw new Error(STORE_ERR[r.category] ?? r.message ?? 'Check failed'); }, 'Connection is healthy')}>Check now</button>
        {info?.moveBackAvailable && <button className="ghost" disabled={move?.status === 'running'} onClick={moveBack}>Move back to One</button>}
        <button className="ghost" onClick={disconnect}>Disconnect</button></p></div>
    : move?.status !== 'running' && <form className="panel" onSubmit={runTest} autoComplete="off"><b>Use your own place</b>
      <div className="row"><div><label>1. Choose a place</label><select value={f.engine} onChange={(e) => { setRes(null); setF({ ...f, engine: e.target.value, port: portOf(e.target.value) }); }}>
        {engineOptions(['mysql', 'postgres', 'mssql', 'mongodb'])}{info?.googleSheetsAvailable && <option value="sheets">Google Sheet (small shops)</option>}</select></div></div>
      {f.engine === 'sheets' ? <>
        <p className="muted">We create one spreadsheet in <b>your</b> Google Drive and can open only that file. Every app keeps its own tabs there. Good for small shops: up to {(info?.sheetsMaxRowsPerTab ?? 20000).toLocaleString()} rows per table, and slower than a database. Apps that cannot work on a Google Sheet stay in One's database.</p>
        {hasData ? <p className="err">Your apps already keep data in One's database, and data cannot be moved into a Google Sheet. Choose MySQL 8, SQL Server or MongoDB and "Move everything" instead.</p>
          : <p><button type="button" className="primary" onClick={() => act(async () => { const r = await api('/v1/data-store/google', { body: {} }); window.location.href = r.url; }, 'Opening Google…')}>2. Connect Google Sheet</button></p>}
      </> : <>
        <p className="muted">Use an <b>empty database</b> and a user that can create tables{f.engine === 'postgres' ? ' (we also add the pg_trgm and citext extensions)' : ' (every app sets up its own)'}. If your database has a firewall, write to us for the address to allow. TLS is required.</p>
        <EngineHint engine={f.engine} />
        <div className="row"><div><label>Host</label><input required value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} /></div>
          <div><label>Port</label><input required type="number" min="1024" max="65535" style={{ width: 90 }} value={f.port} onChange={(e) => setF({ ...f, port: e.target.value })} /></div>
          <div><label>Database</label><input required value={f.database} onChange={(e) => setF({ ...f, database: e.target.value })} /></div></div>
        <div className="row"><div><label>User</label><input required autoComplete="off" name="db-user" data-1p-ignore data-lpignore="true" value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })} /></div>
          <div><label>Password</label><input required type="password" autoComplete="new-password" name="db-password" data-1p-ignore data-lpignore="true" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></div>
          <div><label>TLS</label><select value={f.tlsMode} onChange={(e) => setF({ ...f, tlsMode: e.target.value })}><option value="verify">verify certificate</option><option value="require">require (self-signed ok)</option></select></div></div>
        <p className="row"><button className="ghost">2. Test connection</button>
          {canMove ? <button type="button" className="primary" disabled={!res?.ok} onClick={() => confirm('Move everything into this database?\n\nEvery app copies its data there and checks every table. Your apps pause for this workspace while it runs (usually a minute or two). Only when every app is checked does your workspace switch. If anything fails, nothing switches. The copy in One\'s database is kept.') && act(async () => { setMove(await api('/v1/data-store/move', { body: payload() })); setF({ ...f, password: '' }); setRes(null); }, 'Moving everything… you can watch it here.')}>3. Move everything</button>
            : <button type="button" className="primary" disabled={!res?.ok || (hasData && moveTarget)} onClick={() => confirm('From now on your business data is stored in this database. Continue?') && act(async () => { await api('/v1/data-store', { body: payload() }); setF({ ...f, password: '' }); setRes(null); }, 'Connected. The password is stored encrypted and never shown again.')}>3. Connect</button>}</p>
        {canMove && info?.masterDataInCore && <p className="muted">Your customers and products are still kept the old way. "Move everything" first moves them into the Customers and Products apps (checked), then everything else. If anything fails, everything stays as it was.</p>}
        {res && (res.ok ? <div className="ok">Works: {res.serverVersion}, {res.latencyMs} ms{res.canCreateTables ? '' : '. This user cannot create tables (needed for setup).'}</div> : <div className="err">{STORE_ERR[res.category] ?? res.message}</div>)}
      </>}</form>}
    <HostedInfo />
    <Msg err={err} note={note} /></div>);
}

/** Each app's part of "Move everything": waiting, copying, checked (rows), or failed (why). */
function MoveParts({ apps, master }: { apps?: { slug: string; name: string; status: string; rows?: number; error?: string }[]; master?: { status: string; rows?: number; error?: string } | null }) {
  if (!apps?.length && !master) return null;
  const label: Record<string, string> = { waiting: 'waiting', copying: 'copying…', done: 'checked', failed: 'failed', undone: 'switched back (nothing changed)' };
  return <ul>{master && <li>Customers and products (old place to their apps): {label[master.status] ?? master.status}{master.status === 'done' ? ` (${master.rows ?? 0} records)` : ''}{master.error ? ` – ${master.error}` : ''}</li>}{(apps ?? []).map((a) => <li key={a.slug}>{a.name}: {label[a.status] ?? a.status}{a.status === 'done' ? ` (${a.rows ?? 0} records)` : ''}{a.error ? ` – ${a.error}` : ''}</li>)}</ul>;
}

/** Our hosted database for this workspace (apps in their own containers use it when there is no database of your own). */
function HostedInfo() {
  const [h, setH] = useState<{ database: string; sizeMb: number; limitMb: number } | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => { api('/v1/data-stores').then((r) => setH(r.hosted ?? null)).catch(() => {}); }, []);
  if (!h) return null;
  const pct = Math.min(100, Math.round((h.sizeMb / h.limitMb) * 100));
  return (<div className="panel"><b>Hosted database (ours)</b>
    <p className="muted">Apps that run on their own keep your data here because you have not connected a database for them. Backed up nightly with everything else.</p>
    <p>{h.sizeMb} MB of {h.limitMb} MB used ({pct}%){pct >= 70 ? ' · getting full: connect your own database or ask us for more space' : ''}</p>
    <p className="row"><button className="ghost" onClick={() => openProtected('/v1/data-stores/hosted/export').catch((x) => setErr(errText(x)))}>Export everything</button></p>
    {err && <div className="err">{err}</div>}</div>);
}

// ---------------------------------------------------------------- a database of its own for one app (P7)
/** For apps that run in their own container: keep this app's data in a separate PostgreSQL database, or use the workspace one. */
export function AppDatabasePanel({ slug, name, onChange }: { slug: string; name: string; onChange: () => void }) {
  const [info, setInfo] = useState<any>(null);
  const [f, setF] = useState({ engine: 'postgres', host: '', port: '5432', database: '', user: '', password: '', tlsMode: 'verify' });
  const [res, setRes] = useState<any>(null);
  const load = useCallback(() => { api('/v1/data-stores').then(setInfo).catch(() => {}); onChange(); }, [onChange]);
  useEffect(() => { load(); }, [load]);
  const { err, note, setErr, setNote, act } = useAct(load);
  const payload = () => ({ engine: f.engine, host: f.host, port: Number(f.port), database: f.database, user: f.user, password: f.password, tlsMode: f.tlsMode });
  const runTest = async (e: FormEvent) => { e.preventDefault(); setErr(''); setNote(''); setRes(null); try { setRes(await api('/v1/data-store/test', { body: payload() })); } catch (x) { setErr(errText(x)); } };
  const own = info?.apps?.find((s: any) => s.app_slug === slug);
  const ws = info?.workspace;
  return (<div>
    <div className="panel" style={{ border: '1px solid var(--muted)' }}>{name} can keep its data in <b>your workspace database</b>{ws ? <> ({ws.host} / {ws.database_name})</> : ' (not connected yet)'} or in <b>a separate database just for this app</b>. Switching does not copy records; to take them along, use <b>Move data</b> below. <a href="https://www.thecolloidal.com/guides/your-database" target="_blank" rel="noreferrer">Guide</a></div>
    {own ? <div className="panel"><b>{own.engine === 'sheets' ? 'Google Sheet' : 'Separate database'}</b> <span className="badge">{own.status}</span>
      {own.engine === 'sheets'
        ? <p>In your Google Drive: <a href={`https://docs.google.com/spreadsheets/d/${encodeURIComponent(own.database_name)}`} target="_blank" rel="noreferrer">open the spreadsheet</a>.{own.last_error ? <> <span className="err">{own.last_error}</span></> : ''}</p>
        : <p>{ENGINE_NAME[own.engine] ?? own.engine} · {own.host}{own.engine === 'mongodb' ? '' : `:${own.port}`} / {own.database_name}</p>}
      <p className="row"><button className="ghost" onClick={() => confirm(`Switch ${name} back to the workspace database? Records already in the separate database stay there.`) && act(() => api(`/v1/data-stores/apps/${slug}`, { method: 'DELETE' }), 'Back on the workspace database')}>Use workspace database</button></p></div>
    : <>{info?.googleSheetsAvailable && <div className="panel"><b>Google Sheet</b> <span className="badge">starter</span>
      <p className="muted">For small shops: {name} keeps its data in a Google Sheet in <b>your</b> Google Drive. We can open only that one spreadsheet. Limits apply (one writer at a time, a few thousand rows); you can move to a database later.</p>
      <p><button type="button" className="ghost" onClick={() => act(async () => { const r = await api(`/v1/data-stores/apps/${slug}/google`, { body: {} }); window.location.href = r.url; }, 'Opening Google…')}>Connect Google Sheet</button></p></div>}
      <form className="panel" onSubmit={runTest} autoComplete="off"><b>Separate database for {name}</b>
      <p className="muted">Use an empty database and a user that can create tables; {name} sets up its own tables. If your database has a firewall, write to us for the address to allow.</p>
      <div className="row"><div><label>Database type</label><select value={f.engine} onChange={(e) => { setRes(null); setF({ ...f, engine: e.target.value, port: portOf(e.target.value) }); }}>{engineOptions()}</select></div></div>
      <EngineHint engine={f.engine} />
      <div className="row"><div><label>Host</label><input required value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} /></div>
        <div><label>Port</label><input required type="number" min="1024" max="65535" style={{ width: 90 }} value={f.port} onChange={(e) => setF({ ...f, port: e.target.value })} /></div>
        <div><label>Database</label><input required value={f.database} onChange={(e) => setF({ ...f, database: e.target.value })} /></div></div>
      <div className="row"><div><label>User</label><input required autoComplete="off" name="db-user" data-1p-ignore data-lpignore="true" value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })} /></div>
        <div><label>Password</label><input required type="password" autoComplete="new-password" name="db-password" data-1p-ignore data-lpignore="true" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></div>
        <div><label>TLS</label><select value={f.tlsMode} onChange={(e) => setF({ ...f, tlsMode: e.target.value })}><option value="verify">verify certificate</option><option value="require">require (self-signed ok)</option></select></div></div>
      <p className="row"><button className="ghost">Test connection</button>
        <button type="button" className="primary" disabled={!res?.ok} onClick={() => act(async () => { await api(`/v1/data-stores/apps/${slug}`, { body: payload() }); setF({ ...f, password: '' }); setRes(null); }, `Connected. ${name} now keeps its data there.`)}>Use this database</button></p>
      {res && (res.ok ? <div className="ok">Works: {res.serverVersion}, {res.latencyMs} ms{res.canCreateTables ? '' : '. This user cannot create tables.'}</div> : <div className="err">{STORE_ERR[res.category] ?? res.message}</div>)}</form></>}
    <MoveDataPanel slug={slug} name={name} onDone={load} />
    <Msg err={err} note={note} /></div>);
}

/** R9: copy this app's records to another (empty) database, check every row, then switch. The old copy stays. */
function MoveDataPanel({ slug, name, onDone }: { slug: string; name: string; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [move, setMove] = useState<any>(null);
  const [f, setF] = useState({ engine: 'postgres', host: '', port: '5432', database: '', user: '', password: '', tlsMode: 'verify' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const poll = useCallback(async () => {
    const r = await api(`/v1/data-stores/apps/${slug}/move`).catch(() => null);
    if (!r) return;
    setMove((prev: any) => { if (prev?.status === 'running' && r.move?.status === 'done') onDone(); return r.move; });
  }, [slug, onDone]);
  useEffect(() => { poll(); }, [poll]);
  useEffect(() => { if (move?.status !== 'running') return; const t = setInterval(poll, 2000); return () => clearInterval(t); }, [move?.status, poll]);
  const start = async (e: FormEvent) => {
    e.preventDefault(); setErr('');
    if (!confirm(`Move ${name}'s data to ${f.host} / ${f.database}? ${name} pauses for this workspace while the data is copied and checked. The current copy is kept.`)) return;
    setBusy(true);
    try { setMove(await api(`/v1/data-stores/apps/${slug}/move`, { body: { ...f, port: Number(f.port) } })); setF({ ...f, password: '' }); setOpen(false); }
    catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  const when = (t?: string) => t ? new Date(t).toLocaleString() : '';
  return (<div className="panel"><b>Move data to another database</b>
    <p className="muted">Copies every record of {name} into an <b>empty</b> PostgreSQL, MySQL 8, SQL Server or MongoDB database, checks each table, then {name} uses it. The old copy is not deleted.</p>
    {move && (move.status === 'running' ? <div className="muted">Moving to {move.host} / {move.database_name}… {name} is paused for this workspace until it finishes.</div>
      : move.status === 'done' ? <div className="ok">Moved {move.report?.rows ?? 0} records to {move.host} / {move.database_name} ({when(move.finished_at)}).</div>
      : <div className="err">The move to {move.host} / {move.database_name} failed: {move.error} Nothing was switched.</div>)}
    {move?.status !== 'running' && (!open ? <p><button className="ghost" onClick={() => setOpen(true)}>Move data…</button></p>
      : <form onSubmit={start} autoComplete="off">
        <div className="row"><div><label>Database type</label><select value={f.engine} onChange={(e) => setF({ ...f, engine: e.target.value, port: portOf(e.target.value) })}>{engineOptions()}</select></div></div>
        <EngineHint engine={f.engine} />
        <div className="row"><div><label>Host</label><input required value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} /></div>
          <div><label>Port</label><input required type="number" min="1024" max="65535" style={{ width: 90 }} value={f.port} onChange={(e) => setF({ ...f, port: e.target.value })} /></div>
          <div><label>Database</label><input required value={f.database} onChange={(e) => setF({ ...f, database: e.target.value })} /></div></div>
        <div className="row"><div><label>User</label><input required autoComplete="off" name="db-user" data-1p-ignore data-lpignore="true" value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })} /></div>
          <div><label>Password</label><input required type="password" autoComplete="new-password" name="db-password" data-1p-ignore data-lpignore="true" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></div>
          <div><label>TLS</label><select value={f.tlsMode} onChange={(e) => setF({ ...f, tlsMode: e.target.value })}><option value="verify">verify certificate</option><option value="require">require (self-signed ok)</option></select></div></div>
        <p className="row"><button className="primary" disabled={busy}>{busy ? 'Checking…' : 'Start move'}</button><button type="button" className="ghost" onClick={() => setOpen(false)}>Cancel</button></p></form>)}
    {err && <div className="err">{err}</div>}</div>);
}
