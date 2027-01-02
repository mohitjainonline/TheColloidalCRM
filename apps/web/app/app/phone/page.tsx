'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api, can, errText } from '../../../lib/api';
import { isNativeApp, oneTeam, registerPhone, savedConsent, type Consent } from '../../../lib/native';
import { PageHead, useToast } from '../../ui';

/**
 * N12: the One Team app's consent screen (first run, and any time later from the menu): what is collected, where it
 * goes, a switch per feature, English + Hindi. Nothing is read from the phone before the person says yes here; every
 * switch can be turned off again. In a normal browser this page explains the app and where to download it.
 */
const T = {
  en: {
    title: 'Phone app: your permission', sub: 'One Team can put your work calls on the CRM by itself. You choose what it may do; change it any time here.',
    what: 'What is collected and where it goes',
    callLog: 'Call log', callLogText: 'For each call: the number, incoming / outgoing / missed, time and duration. It goes to your company\'s CRM (One) and is matched to the lead or customer with that number. Personal numbers that match nobody stay in a "Calls" list only you and your managers see.',
    rec: 'Call recordings', recText: 'Only the files your phone\'s own call recorder already makes. You pick the recordings folder once. Each recording of a work call is uploaded to your company\'s own Google Drive and linked to the call. One keeps no copy.',
    push: 'Notifications', pushText: 'New lead given to you, follow-up due, a ticket, an AI action waiting for you.',
    wifi: 'Upload recordings on Wi-Fi only',
    off: 'Call tracking is off for your business. An admin can turn it on in Settings → Phone app; until then only notifications and calling work.',
    save: 'Save and continue', saved: 'Saved', pick: 'Pick the recordings folder', picked: 'Folder', notApp: 'Open this page in the One Team app on your Android phone to set it up.',
    download: 'Download the One Team app (Android)', policy: 'You can turn any of these off here at any time; your company can also switch call tracking off for everyone.'
  },
  hi: {
    title: 'फ़ोन ऐप: आपकी अनुमति', sub: 'One Team आपकी काम की कॉल अपने आप CRM में डाल सकता है। क्या करने दें, आप चुनें; यहाँ कभी भी बदल सकते हैं।',
    what: 'क्या लिया जाता है और कहाँ जाता है',
    callLog: 'कॉल लॉग', callLogText: 'हर कॉल का नंबर, आने वाली / जाने वाली / मिस्ड, समय और अवधि। यह आपकी कंपनी के CRM (One) में जाता है और उस नंबर वाले लीड या ग्राहक से जुड़ता है। जो नंबर किसी से नहीं मिलते, वे "Calls" सूची में रहते हैं जिसे सिर्फ़ आप और आपके मैनेजर देखते हैं।',
    rec: 'कॉल रिकॉर्डिंग', recText: 'सिर्फ़ वही फ़ाइलें जो आपके फ़ोन का अपना कॉल रिकॉर्डर पहले से बनाता है। रिकॉर्डिंग फ़ोल्डर एक बार चुनें। काम की कॉल की हर रिकॉर्डिंग आपकी कंपनी के अपने Google Drive में जाती है और कॉल से जुड़ती है। One कोई कॉपी नहीं रखता।',
    push: 'सूचनाएँ', pushText: 'नया लीड आपको मिला, फ़ॉलो-अप का समय, टिकट, AI का कोई काम आपकी हाँ के इंतज़ार में।',
    wifi: 'रिकॉर्डिंग सिर्फ़ Wi-Fi पर भेजें',
    off: 'आपके बिज़नेस में कॉल ट्रैकिंग बंद है। एडमिन Settings → Phone app में चालू कर सकते हैं; तब तक सिर्फ़ सूचनाएँ और कॉल करना चलेगा।',
    save: 'सेव करें और आगे बढ़ें', saved: 'सेव हो गया', pick: 'रिकॉर्डिंग फ़ोल्डर चुनें', picked: 'फ़ोल्डर', notApp: 'इसे सेट करने के लिए यह पेज अपने Android फ़ोन पर One Team ऐप में खोलें।',
    download: 'One Team ऐप डाउनलोड करें (Android)', policy: 'इनमें से कुछ भी आप यहाँ कभी भी बंद कर सकते हैं; आपकी कंपनी भी सबके लिए कॉल ट्रैकिंग बंद कर सकती है।'
  }
};

export default function PhoneSetup() {
  const toast = useToast();
  const [lang, setLang] = useState<'en' | 'hi'>('en');
  const [c, setC] = useState<Consent>({ callLog: false, recordings: false, push: true, lang: 'en' });
  const [cfg, setCfg] = useState<{ calls: { enabled: boolean; recordings: boolean; wifiOnly: boolean }; pushAvailable: boolean } | null>(null);
  const [native, setNative] = useState(false); const [flavor, setFlavor] = useState<'team' | 'play'>('team');
  const [folder, setFolder] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  const [apk, setApk] = useState<string | null>(null); const [wifi, setWifi] = useState(true);
  const t = T[lang];
  useEffect(() => {
    const s = savedConsent(); if (s) { setC(s); setLang(s.lang); }
    setNative(isNativeApp());
    oneTeam()?.info().then((i) => { setFlavor(i.flavor); setFolder(i.folderName); setWifi(i.wifiOnly); }).catch(() => {});
    api('/v1/mobile/config').then(setCfg).catch(() => {});
    fetch('/api/v1/mobile/update?versionCode=0').then((r) => r.json()).then((u) => setApk(u?.latest?.url ?? null)).catch(() => {});
  }, []);
  const tracking = !!cfg?.calls.enabled && flavor === 'team';
  const save = async () => {
    setBusy(true);
    try {
      const p = oneTeam()!;
      let callLog = tracking && c.callLog;
      if (callLog) callLog = (await p.requestCallLog()).granted;
      const consent = { ...c, callLog, recordings: callLog && c.recordings && !!cfg?.calls.recordings, lang };
      await registerPhone(consent, wifi); setC(consent);
      toast(t.saved);
      if (callLog) void p.syncNow().catch(() => {});
    } catch (e) { toast(errText(e), true); } finally { setBusy(false); }
  };
  const sw = (key: 'callLog' | 'recordings' | 'push', title: string, text: string, disabled = false) => (
    <label className="card" style={{ display: 'flex', gap: 12, alignItems: 'flex-start', opacity: disabled ? 0.55 : 1 }}>
      <input type="checkbox" checked={c[key] && !disabled} disabled={disabled || !native} onChange={(e) => setC({ ...c, [key]: e.target.checked })} style={{ marginTop: 4, minHeight: 0 }} />
      <span><b>{title}</b><br /><span className="muted">{text}</span></span>
    </label>);
  return (<>
    <PageHead title={t.title} sub={t.sub} actions={<button className="ghost small" onClick={() => setLang(lang === 'en' ? 'hi' : 'en')}>{lang === 'en' ? 'हिंदी' : 'English'}</button>} />
    {!native && <div className="notice">{t.notApp} {apk && <a href={apk} rel="noopener">{t.download}</a>}</div>}
    {cfg && !cfg.calls.enabled && <div className="notice">{t.off}{can('calls.settings') && <> <Link href="/app/settings#phone">Settings → Phone app</Link></>}</div>}
    <h3>{t.what}</h3>
    {flavor === 'team' && sw('callLog', t.callLog, t.callLogText, !tracking)}
    {flavor === 'team' && sw('recordings', t.rec, t.recText, !tracking || !cfg?.calls.recordings || !c.callLog)}
    {flavor === 'team' && native && c.recordings && tracking && <div className="row" style={{ margin: '8px 0 16px' }}>
      <button className="ghost" onClick={async () => { const r = await oneTeam()!.pickRecordingsFolder(); if (r.picked) setFolder(r.name); }}>{t.pick}</button>
      {folder && <span className="muted">{t.picked}: {folder}</span>}
      <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}><input type="checkbox" checked={wifi} onChange={(e) => setWifi(e.target.checked)} style={{ minHeight: 0 }} />{t.wifi}</label></div>}
    {sw('push', t.push, t.pushText, !cfg?.pushAvailable)}
    <p className="muted">{t.policy}</p>
    {native && <button className="primary" disabled={busy} onClick={save}>{busy ? '…' : t.save}</button>}
  </>);
}
