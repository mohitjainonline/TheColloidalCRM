'use client';
import { useState, type FormEvent } from 'react';
import { api, errText, setSession } from '../../lib/api';
import { Field } from '../ui';
import '../crm.css';

export default function Login() {
  const [mode, setMode] = useState<'login' | 'signup'>('signup');
  const [f, setF] = useState({ email: '', password: '', fullName: '', businessName: '' });
  const [tenants, setTenants] = useState<{ id: string; name?: string }[] | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  async function submit(e: FormEvent, tenantId?: string) {
    e.preventDefault(); setErr(''); setBusy(true);
    try {
      const r = mode === 'signup'
        ? await api('/v1/auth/signup', { body: { email: f.email, password: f.password, fullName: f.fullName, businessName: f.businessName } })
        : await api('/v1/auth/login', { body: { email: f.email, password: f.password, ...(tenantId ? { tenantId } : {}) } });
      if (r.needsTenant) { setTenants(r.tenants); return; }
      setSession(r); window.location.href = '/app';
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
          <Field label="Email"><input type="email" required autoComplete="email" value={f.email} onChange={set('email')} /></Field>
          <Field label="Password" hint={mode === 'signup' ? 'At least 10 characters.' : undefined}><input type="password" required minLength={mode === 'signup' ? 10 : 1} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} value={f.password} onChange={set('password')} /></Field>
          {err && <div className="err">{err}</div>}
          {tenants && <div style={{ marginBottom: 12 }}><p className="muted">You belong to more than one business. Choose one:</p><div className="row">{tenants.map((t) => <button key={t.id} type="button" className="ghost" onClick={(e) => submit(e, t.id)}>{t.name ?? t.id}</button>)}</div></div>}
          <button className="primary" style={{ width: '100%' }} disabled={busy}>{busy ? 'Please wait…' : mode === 'signup' ? 'Create account' : 'Sign in'}</button>
          <p style={{ textAlign: 'center', marginTop: 18 }}>
            {mode === 'signup' ? <>Already have an account? <a href="#" onClick={(e) => { e.preventDefault(); setMode('login'); setErr(''); }}>Sign in</a></> : <>New here? <a href="#" onClick={(e) => { e.preventDefault(); setMode('signup'); setErr(''); }}>Create an account</a></>}
          </p>
        </form>
      </div>
    </div>
  );
}
