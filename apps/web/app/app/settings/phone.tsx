'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { api, errText } from '../../../lib/api';
import { useToast } from '../../ui';

/**
 * N12 Settings → Phone app (calls.settings): call tracking for the whole business (off by default), recordings into the
 * business's own Google Drive, Wi-Fi-only default, unknown numbers; and the team's phones (who allowed what, last sync).
 */
type Settings = { enabled: boolean; recordings: boolean; wifiOnly: boolean; unknownCalls: boolean };
type Device = { deviceId: string; userName: string; flavor: string; appVersion: string | null; model: string | null; consent: { callLog?: boolean; recordings?: boolean; push?: boolean }; push: boolean; lastSeenAt: string; lastSyncAt: string | null };

export function PhonePanel() {
  const toast = useToast();
  const [s, setS] = useState<Settings | null>(null); const [drive, setDrive] = useState<{ available: boolean; connected: boolean } | null>(null);
  const [push, setPush] = useState(false); const [devices, setDevices] = useState<Device[]>([]); const [apk, setApk] = useState<string | null>(null);
  const load = useCallback(() => {
    api('/v1/mobile/config').then((r) => { setS(r.calls); setDrive(r.drive); setPush(r.pushAvailable); }).catch((e) => toast(errText(e), true));
    api('/v1/mobile/devices').then((r) => setDevices(r.data)).catch(() => {});
    fetch('/api/v1/mobile/update?versionCode=0').then((r) => r.json()).then((u) => setApk(u?.latest?.url ?? null)).catch(() => {});
  }, [toast]);
  useEffect(() => { load(); }, [load]);
  const save = async (patch: Partial<Settings>) => {
    if (!s) return;
    try { setS(await api('/v1/mobile/settings', { method: 'PUT', body: { ...s, ...patch } })); toast('Saved'); } catch (e) { toast(errText(e), true); }
  };
  const connect = async () => { try { window.location.href = (await api('/v1/mobile/drive/google', { body: {} })).url; } catch (e) { toast(errText(e), true); } };
  if (!s) return <p className="muted">Loading…</p>;
  const sw = (key: keyof Settings, label: string, hint: string, disabled = false) => (
    <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', margin: '10px 0', opacity: disabled ? 0.55 : 1 }}>
      <input type="checkbox" checked={s[key] && !disabled} disabled={disabled} onChange={(e) => save({ [key]: e.target.checked })} style={{ marginTop: 4, minHeight: 0 }} />
      <span><b>{label}</b><br /><span className="muted">{hint}</span></span></label>);
  return (<>
    <div className="card">
      <h3 style={{ marginTop: 0 }}>📱 One Team app (Android)</h3>
      <p className="muted">Your team installs the One Team app (a direct download, not from the Play Store yet). It opens One, calls leads and customers from the phone, and, when you turn it on here and each person agrees on their phone, puts their work calls and the phone recorder&apos;s recordings on the timeline. {apk ? <a href={apk} rel="noopener">Download the app</a> : 'The download link appears here once the first version is published.'} · <Link href="/app/phone">Consent screen</Link> · <Link href="/app/calls">Phone calls</Link></p>
      {sw('enabled', 'Call tracking', 'Phones with the app may send their call log (number, in / out / missed, time, duration). Each person still has to allow it on their phone, and can turn it off there.')}
      {sw('recordings', 'Call recordings', 'Upload the files the phone\'s own recorder makes (Samsung, Xiaomi, Realme, OnePlus, Vivo, Google Phone…) into your Google Drive, linked to the call. One keeps no copy.', !s.enabled)}
      {s.enabled && s.recordings && drive && !drive.connected && <div className="notice">Recordings need your Google Drive. {drive.available ? <button className="small" onClick={connect}>Connect Google Drive</button> : 'Google sign-in is not set up on this server yet.'}</div>}
      {s.enabled && s.recordings && drive?.connected && <p className="muted">✓ Google Drive connected: recordings go to the folder &quot;One – Call recordings – your business&quot;.</p>}
      {sw('wifiOnly', 'Upload on Wi-Fi only (default for new phones)', 'Each person can change this on their phone.', !s.enabled || !s.recordings)}
      {sw('unknownCalls', 'Keep calls with unknown numbers', 'Numbers that are no lead or customer stay in Phone calls (a lead can be made from them). Off = such calls are not kept at all.', !s.enabled)}
      <p className="muted">Notifications on the phone: {push ? 'on (Firebase is set up).' : 'not set up on this server yet — the bell in One works as always.'}</p>
    </div>
    <div className="card tablewrap" style={{ padding: 0 }}>
      <table><thead><tr><th>Person</th><th>Phone</th><th>Allowed</th><th>Last sync</th></tr></thead>
        <tbody>{devices.map((d) => <tr key={d.deviceId + d.userName}><td>{d.userName}</td><td>{d.model ?? 'Android'}{d.appVersion ? ` · v${d.appVersion}` : ''}{d.flavor === 'play' ? ' · Play' : ''}</td>
          <td>{[d.consent.callLog && 'call log', d.consent.recordings && 'recordings', d.push && 'notifications'].filter(Boolean).join(', ') || '—'}</td>
          <td>{d.lastSyncAt ? new Date(d.lastSyncAt).toLocaleString('en-IN') : '—'}</td></tr>)}</tbody></table>
      {devices.length === 0 && <p className="muted" style={{ padding: 18 }}>No phone has the app yet.</p>}
    </div>
  </>);
}
