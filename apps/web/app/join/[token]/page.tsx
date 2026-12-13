'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, errText, setSession } from '../../../lib/api';
import { renderGoogleButton } from '../../../lib/google';
import { Field } from '../../ui';
import '../../crm.css';

/**
 * A team member's link (N1): the owner added them in Settings → Team. Email members accept the invite by choosing a password
 * (or continuing with Google using the same address); code members choose their PIN. Then they are signed in.
 */
interface Info { business: string; name: string | null; purpose: 'accept' | 'set_pin'; email: string | null; employeeCode: string | null; existingAccount?: boolean; googleAvailable: boolean }

export default function Join({ params }: { params: { token: string } }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [gone, setGone] = useState('');
  const [secret, setSecret] = useState(''); const [again, setAgain] = useState('');
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const [gClient, setGClient] = useState<string | null>(null);
  const gBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    api<Info>(`/v1/team/join/${params.token}`).then(setInfo).catch((e) => setGone(errText(e)));
    api('/v1/auth/google').then((c) => setGClient(c.available ? c.clientId : null)).catch(() => {});
  }, [params.token]);
  const finish = async (body: object) => {
    setErr(''); setBusy(true);
    try { setSession(await api(`/v1/team/join/${params.token}`, { body })); window.location.href = '/app'; }
    catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  useEffect(() => {
    if (!gClient || !gBox.current || info?.purpose !== 'accept') return;
    renderGoogleButton(gBox.current, gClient, (credential) => void finish({ googleCredential: credential })).catch(() => {});
  }, [gClient, info]);   // eslint-disable-line react-hooks/exhaustive-deps

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!info?.existingAccount && secret !== again) { setErr(info?.purpose === 'set_pin' ? 'The two PINs are not the same.' : 'The two passwords are not the same.'); return; }
    await finish(info?.purpose === 'set_pin' ? { pin: secret } : { password: secret });
  }

  return (
    <div className="auth">
      <div className="hero"><h1>Welcome to the team.</h1><ul><li>Your owner added you to their business on One.</li><li>Your account belongs to this business only.</li></ul></div>
      <div className="formside">
        {gone ? <div className="box"><h1>This link does not work</h1><p className="muted">{gone}</p><p><a href="/login">Go to sign in</a></p></div>
          : !info ? <div className="box"><p className="muted">Loading…</p></div>
          : <form className="box" onSubmit={submit}>
            <h1 style={{ marginBottom: 6 }}>{info.business}</h1>
            <p className="muted" style={{ marginTop: 0 }}>{info.name ? `Hi ${info.name}. ` : ''}{info.purpose === 'set_pin'
              ? <>Your employee code is <b>{info.employeeCode}</b>. Choose a PIN (4 to 6 digits). You sign in with the code and this PIN.</>
              : info.existingAccount
                ? <>You were invited as <b>{info.email}</b>. You already have a One account: sign in with its password{gClient ? ' or Google' : ''} to add this business to it.</>
                : <>You were invited as <b>{info.email}</b>. Choose a password to join{gClient ? ', or continue with Google using this address' : ''}.</>}</p>
            {info.purpose === 'set_pin' ? <>
              <Field label="New PIN"><input type="password" required inputMode="numeric" pattern="[0-9]{4,6}" maxLength={6} autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} /></Field>
              <Field label="PIN again"><input type="password" required inputMode="numeric" pattern="[0-9]{4,6}" maxLength={6} autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} /></Field>
            </> : info.existingAccount ? <>
              <Field label="Your One password"><input type="password" required autoComplete="current-password" value={secret} onChange={(e) => setSecret(e.target.value)} /></Field>
            </> : <>
              <Field label="Password" hint="At least 10 characters."><input type="password" required minLength={10} autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} /></Field>
              <Field label="Password again"><input type="password" required minLength={10} autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} /></Field>
            </>}
            {err && <div className="err">{err}</div>}
            <button className="primary" style={{ width: '100%' }} disabled={busy}>{busy ? 'Please wait…' : info.purpose === 'set_pin' ? 'Save PIN and sign in' : 'Join'}</button>
            {info.purpose === 'accept' && gClient && <><p className="muted" style={{ textAlign: 'center', margin: '14px 0' }}>or</p>
              <div ref={gBox} style={{ display: 'flex', justifyContent: 'center', minHeight: 44 }} /></>}
          </form>}
      </div>
    </div>
  );
}
