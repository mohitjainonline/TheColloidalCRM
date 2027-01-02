/**
 * N12: the "One Team" Android app (apps/mobile) shows this same web app in a Capacitor WebView. Inside the app the page
 * has `window.Capacitor` (injected by the app for this site only) and the app's own plugin `OneTeam` (apps/mobile/android:
 * direct dialing, call log + recordings sync, device info); push comes through @capacitor/push-notifications.
 * In a normal browser none of this exists and every function here falls back (tel: links, no push) — so the web app
 * never depends on the phone app.
 */
import { api } from './api';

type Listener = { remove: () => Promise<void> | void };
interface OneTeamPlugin {
  info(): Promise<{ deviceId: string; versionName: string; versionCode: number; flavor: 'team' | 'play'; model: string; callLogAllowed: boolean; callPhoneAllowed: boolean; folderPicked: boolean; folderName: string | null; wifiOnly: boolean; lastSyncAt: number | null; pushReady: boolean }>;
  call(o: { phone: string }): Promise<{ dialed: 'direct' | 'dialer' }>;
  requestCallLog(): Promise<{ granted: boolean }>;
  pickRecordingsFolder(): Promise<{ picked: boolean; name: string | null }>;
  configure(o: { apiBase: string; deviceKey: string | null; callLog: boolean; recordings: boolean; wifiOnly: boolean }): Promise<void>;
  syncNow(): Promise<{ sent: number; uploaded: number }>;
  openUrl(o: { url: string }): Promise<void>;
}
interface PushPlugin {
  checkPermissions(): Promise<{ receive: string }>;
  requestPermissions(): Promise<{ receive: string }>;
  register(): Promise<void>;
  createChannel?(c: { id: string; name: string; importance: number }): Promise<void>;
  addListener(ev: string, f: (x: any) => void): Promise<Listener>;
}
interface AppPlugin { addListener(ev: string, f: (x: any) => void): Promise<Listener>; minimizeApp?(): Promise<void>; exitApp(): Promise<void> }
interface Cap { isNativePlatform?: () => boolean; getPlatform?: () => string; Plugins: Record<string, unknown> }

const cap = (): Cap | null => (typeof window !== 'undefined' ? ((window as unknown as { Capacitor?: Cap }).Capacitor ?? null) : null);
export const isNativeApp = (): boolean => !!cap()?.isNativePlatform?.() && !!cap()?.Plugins?.OneTeam;
const plugin = <T>(name: string): T | null => (isNativeApp() ? ((cap()!.Plugins[name] as T | undefined) ?? null) : null);
export const oneTeam = () => plugin<OneTeamPlugin>('OneTeam');

export interface Consent { callLog: boolean; recordings: boolean; push: boolean; lang: 'en' | 'hi' }
const CONSENT_KEY = 'one.team.consent';
export const savedConsent = (): Consent | null => { try { return JSON.parse(localStorage.getItem(CONSENT_KEY) || 'null'); } catch { return null; } };

/**
 * Call a number. In the app: the phone dials directly (or opens its dialer when direct calling is not allowed);
 * `logged` = the call will come on the timeline by itself (call tracking on for this phone). In a browser: the tel: link.
 */
export async function placeCall(phone: string): Promise<{ dialed: 'direct' | 'dialer' | 'tel'; logged: boolean }> {
  const p = oneTeam();
  if (p) {
    const r = await p.call({ phone });
    const c = savedConsent(); const i = await p.info().catch(() => null);
    return { dialed: r.dialed, logged: !!c?.callLog && !!i?.callLogAllowed && i.flavor === 'team' };
  }
  window.location.href = `tel:${phone}`;
  return { dialed: 'tel', logged: false };
}

let pushToken: string | null = null;
/** Registers this phone with core (consent + push token) and hands the device key to the native sync. */
export async function registerPhone(consent: Consent, wifiOnly?: boolean): Promise<{ callLog: boolean; recordings: boolean; wifiOnly: boolean }> {
  const p = oneTeam(); if (!p) throw new Error('Not in the One Team app');
  localStorage.setItem(CONSENT_KEY, JSON.stringify(consent));
  const info = await p.info();
  const r = await api<{ deviceKey: string; calls: { callLog: boolean; recordings: boolean; wifiOnly: boolean }; pushAvailable: boolean }>('/v1/mobile/devices', { body: {
    deviceId: info.deviceId, platform: 'android', flavor: info.flavor, appVersion: info.versionName, model: info.model.slice(0, 80), fcmToken: consent.push ? pushToken : null, consent } });
  await p.configure({ apiBase: `${window.location.origin}/api`, deviceKey: r.deviceKey, callLog: r.calls.callLog, recordings: r.calls.recordings, wifiOnly: wifiOnly ?? info.wifiOnly ?? r.calls.wifiOnly });
  return r.calls;
}

/** Signing out in the app: the phone's key stops working and the native sync stops. */
export async function forgetPhone(): Promise<void> {
  const p = oneTeam(); if (!p) return;
  const info = await p.info().catch(() => null);
  if (info) await api(`/v1/mobile/devices/${info.deviceId}`, { method: 'DELETE' }).catch(() => {});
  await p.configure({ apiBase: '', deviceKey: null, callLog: false, recordings: false, wifiOnly: true }).catch(() => {});
}

let started = false;
/**
 * Once per page load in the app: push (permission, token, taps → open the link), back button, deep links, and the
 * APK update check. `go` navigates inside the web app.
 */
export async function startNative(go: (path: string) => void, onUpdate: (u: { version: string; url: string; mandatory: boolean; notes: string | null }) => void): Promise<void> {
  if (started || !isNativeApp()) return; started = true;
  const inside = (link: unknown): string | null => {
    if (typeof link !== 'string') return null;
    try { const u = new URL(link, window.location.origin); return u.origin === window.location.origin && u.pathname.startsWith('/app') ? u.pathname + u.search : null; } catch { return null; }
  };
  const app = plugin<AppPlugin>('App');
  if (app) {
    await app.addListener('backButton', (e: { canGoBack: boolean }) => { if (e.canGoBack) window.history.back(); else void (app.minimizeApp ? app.minimizeApp() : app.exitApp()); });
    await app.addListener('appUrlOpen', (e: { url: string }) => {
      // https://one.thecolloidal.com/app/... (verified app link) or oneteam://app/... (custom scheme)
      const path = e.url.startsWith('oneteam://') ? inside(`/${e.url.slice('oneteam://'.length)}`) : inside(e.url);
      if (path) go(path);
    });
    await app.addListener('appStateChange', (s: { isActive: boolean }) => { if (s.isActive && savedConsent()?.callLog) void oneTeam()?.syncNow().catch(() => {}); });
  }
  const info = await oneTeam()!.info().catch(() => null);
  const push = plugin<PushPlugin>('PushNotifications');
  if (push && info?.pushReady && savedConsent()?.push !== false) {
    await push.addListener('registration', (t: { value: string }) => {
      pushToken = t.value;
      const c = savedConsent();
      if (c) void registerPhone(c).catch(() => {});
    });
    await push.addListener('pushNotificationActionPerformed', (a: { notification?: { data?: { link?: string } } }) => { const p = inside(a.notification?.data?.link); if (p) go(p); });
    const perm = await push.checkPermissions().catch(() => ({ receive: 'denied' }));
    const ok = perm.receive === 'granted' || (perm.receive !== 'denied' && (await push.requestPermissions().catch(() => ({ receive: 'denied' }))).receive === 'granted');
    if (ok) { await push.createChannel?.({ id: 'one_default', name: 'One', importance: 4 }).catch(() => {}); await push.register().catch(() => {}); }
  }
  if (info && info.flavor === 'team') {
    const u = await fetch(`/api/v1/mobile/update?versionCode=${info.versionCode}&flavor=team`).then((r) => r.json()).catch(() => null) as { available: boolean; mandatory: boolean; latest: { version: string; url: string; notes: string | null } | null } | null;
    if (u?.available && u.latest) onUpdate({ version: u.latest.version, url: u.latest.url, mandatory: u.mandatory, notes: u.latest.notes });
  }
  if (savedConsent()?.callLog) void oneTeam()!.syncNow().catch(() => {});
}
