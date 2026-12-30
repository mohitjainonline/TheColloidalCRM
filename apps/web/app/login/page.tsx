'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, errText, setSession } from '../../lib/api';

/** N8: back to the page that sent the person here (e.g. an AI app's "Allow" screen); only a path on this site. */
function afterLogin(): string {
  const n = new URLSearchParams(window.location.search).get('next') ?? '';
  return n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') ? n : '/app';
}
import { Field } from '../ui';
import { facebookLoginToken, type FbConfig } from '../../lib/facebook';
import { renderGoogleButton } from '../../lib/google';
import '../crm.css';

export default function Login() {
  const [mode, setMode] = useState<'login' | 'signup'>('signup');
  const [f, setF] = useState({ email: '', password: '', fullName: '', businessName: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [fbc, setFbc] = useState<FbConfig>({ available: false });
  // signing up with Facebook or Google: the business name is still needed (the token from their window is kept until then)
  const [social, setSocial] = useState<{ provider: 'facebook' | 'google'; token: string } | null>(null);
  const fbToken = social?.token ?? null;
  const [gClient, setGClient] = useState<string | null>(null);
  const gBox = useRef<HTMLDivElement>(null);
  useEffect(() => { api('/v1/auth/facebook').then(setFbc).catch(() => {}); api('/v1/auth/google').then((c) => setGClient(c.available ? c.clientId : null)).catch(() => {}); }, []);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  // signing in: one box for an email or an employee code (N1). Without '@' it is a code, and the second box is the PIN.
  const isCode = mode === 'login' && f.email.trim().length > 0 && !f.email.includes('@');
  // an account in several businesses chooses one after signing in (the last chosen comes first)
  const [tenants, setTenants] = useState<{ id: string; name: string; role: string; last: boolean }[] | null>(null);
  async function withSocial(provider: 'facebook' | 'google', token: string, extra: { businessName?: string; fullName?: string; tenantId?: string } = {}) {
    const r = await api(`/v1/auth/${provider}`, { body: { ...(provider === 'google' ? { credential: token } : { accessToken: token }), ...extra } });
    if (r.needsSignup) { setSocial({ provider, token }); setMode('signup'); setF((x) => ({ ...x, fullName: r.name ?? x.fullName, email: r.email })); return; }
    if (r.needsTenant) { setSocial({ provider, token }); setMode('login'); setTenants(r.tenants); return; }
    setSession(r); window.location.href = afterLogin();
  }
  async function facebook() {
    setErr(''); setBusy(true);
    try { await withSocial('facebook', await facebookLoginToken(fbc)); } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  useEffect(() => {
    if (!gClient || !gBox.current || social) return;
    renderGoogleButton(gBox.current, gClient, (credential) => { setErr(''); setBusy(true); withSocial('google', credential).catch((x) => setErr(errText(x))).finally(() => setBusy(false)); })
      .catch((x) => setErr(errText(x)));
  }, [gClient, social]);

  async function submit(e: FormEvent | null, tenantId?: string) {
    e?.preventDefault(); setErr(''); setBusy(true);
    try {
      if (social) { await withSocial(social.provider, social.token, tenantId ? { tenantId } : { businessName: f.businessName, fullName: f.fullName }); return; }
      const r = mode === 'signup'
        ? await api('/v1/auth/signup', { body: { email: f.email, password: f.password, fullName: f.fullName, businessName: f.businessName } })
        : await api('/v1/auth/login', { body: { identifier: f.email.trim(), ...(isCode ? { pin: f.password } : { password: f.password }), ...(tenantId ? { tenantId } : {}) } });
      if (r.needsTenant) { setTenants(r.tenants); return; }
      setSession(r); window.location.href = afterLogin();
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }

  return (
    <div className="auth">
      <div className="hero">
        <h1>Run your wholesale business from one simple place.</h1>
        <ul><li>Customers, products, orders and invoices, ready in minutes</li><li>Start empty, add only the apps you need: stock, WhatsApp, AI, payments</li><li>Your business data stays in your own database</li></ul>
      </div>
      <div className="formside">
        <form className="box" onSubmit={submit}>
          <h1 style={{ marginBottom: 6 }}>{mode === 'signup' ? 'Create your account' : 'Welcome back'}</h1>
          <p className="muted" style={{ marginTop: 0 }}>{mode === 'signup' ? 'It takes less than a minute. No card needed.' : 'Sign in to continue.'}</p>
          {mode === 'signup' && <>
            <Field label="Your name"><input required autoComplete="name" value={f.fullName} onChange={set('fullName')} /></Field>
            <Field label="Business name"><input required minLength={2} autoComplete="organization" value={f.businessName} onChange={set('businessName')} /></Field>
          </>}
          {fbToken
            ? <p className="muted">{mode === 'signup' ? <>Signing up with {social?.provider === 'google' ? 'Google' : 'Facebook'} as <b>{f.email}</b>. Add your business name to finish.</> : `Signed in with ${social?.provider === 'google' ? 'Google' : 'Facebook'}.`}</p>
            : <>
              {mode === 'signup'
                ? <Field label="Email"><input type="email" required autoComplete="email" value={f.email} onChange={set('email')} /></Field>
                : <Field label="Email or employee code" hint="Team members who sign in with a code (like SHA-07) type the code here."><input required autoComplete="username" autoCapitalize="none" value={f.email} onChange={set('email')} /></Field>}
              {isCode
                ? <Field label="PIN" hint="4 to 6 digits. Forgot it? Ask your owner to reset it."><input type="password" required inputMode="numeric" pattern="[0-9]{4,6}" maxLength={6} autoComplete="current-password" value={f.password} onChange={set('password')} /></Field>
                : <Field label="Password" hint={mode === 'signup' ? 'At least 10 characters.' : undefined}><input type="password" required minLength={mode === 'signup' ? 10 : 1} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} value={f.password} onChange={set('password')} /></Field>}
            </>}
          {err && <div className="err">{err}</div>}
          {tenants && <div className="choose" style={{ marginBottom: 14 }}>
            <p style={{ margin: '0 0 8px' }}><b>Choose a business</b></p>
            {tenants.map((t) => <button key={t.id} type="button" className="ghost" disabled={busy} onClick={() => submit(null, t.id)}
              style={{ display: 'flex', width: '100%', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, textAlign: 'left' }}>
              <span><b>{t.name}</b><br /><span className="muted" style={{ fontSize: '.85rem' }}>{t.role === 'owner' ? 'Owner' : t.role.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())}</span></span>
              {t.last && <span className="badge">Last used</span>}</button>)}
          </div>}
          {!(fbToken && mode === 'login') && !tenants && <button className="primary" style={{ width: '100%' }} disabled={busy}>{busy ? 'Please wait…' : mode === 'signup' ? 'Create account' : 'Sign in'}</button>}
          {mode === 'signup' && <p className="muted" style={{ fontSize: '.8rem', textAlign: 'center', margin: '10px 0 0' }}>By creating an account you agree to our <a href="https://www.thecolloidal.com/terms" target="_blank" rel="noreferrer">Terms</a>, <a href="https://www.thecolloidal.com/privacy" target="_blank" rel="noreferrer">Privacy Policy</a> and <a href="https://www.thecolloidal.com/dpa" target="_blank" rel="noreferrer">Data Processing Agreement</a>.</p>}
          {(fbc.available || gClient) && !social && <>
            <p className="muted" style={{ textAlign: 'center', margin: '14px 0' }}>or</p>
            {gClient && <div ref={gBox} style={{ display: 'flex', justifyContent: 'center', marginBottom: 10, minHeight: 44 }} />}
            {fbc.available && <button type="button" className="ghost" style={{ width: '100%' }} disabled={busy} onClick={facebook}>Continue with Facebook</button>}
          </>}
          {social && <p style={{ textAlign: 'center', marginTop: 12 }}><a href="#" onClick={(e) => { e.preventDefault(); setSocial(null); setTenants(null); setErr(''); }}>Use email and password instead</a></p>}
          <p style={{ textAlign: 'center', marginTop: 18 }}>
            {mode === 'signup' ? <>Already have an account? <a href="#" onClick={(e) => { e.preventDefault(); setMode('login'); setErr(''); }}>Sign in</a></> : <>New here? <a href="#" onClick={(e) => { e.preventDefault(); setMode('signup'); setErr(''); }}>Create an account</a></>}
          </p>
        </form>
      </div>
    </div>
  );
}
