import { createSign } from 'node:crypto';
import type { Pool } from '@crm/db';

/**
 * N12: push to the One Team app through Firebase Cloud Messaging (HTTP v1 API). Optional: configured only when the
 * Firebase service account's JSON key is in the environment (FCM_SERVICE_ACCOUNT_JSON, plain JSON or base64 of it).
 * Without it nothing is sent and nothing breaks (the bell works as before). The access token (scope
 * firebase.messaging) is made from the service account's key (a signed JWT, RFC 7523) and kept in memory for ~55 minutes.
 * A token FCM calls unknown (UNREGISTERED / invalid) is removed from the device so it is not tried again.
 */
export interface ServiceAccount { project_id: string; client_email: string; private_key: string; token_uri?: string }
export interface PushMessage { title: string; body?: string; link?: string }

export function parseServiceAccount(raw: string | undefined): ServiceAccount | null {
  if (!raw) return null;
  const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
  try {
    const j = JSON.parse(text) as Partial<ServiceAccount>;
    if (typeof j.project_id !== 'string' || typeof j.client_email !== 'string' || typeof j.private_key !== 'string') return null;
    return { project_id: j.project_id, client_email: j.client_email, private_key: j.private_key, token_uri: j.token_uri };
  } catch { return null; }
}

const b64u = (v: string | Buffer) => Buffer.from(v).toString('base64url');

export class FcmPush {
  private token: { value: string; exp: number } | null = null;
  constructor(private sa: ServiceAccount, private http: typeof fetch = fetch) {}

  get projectId() { return this.sa.project_id; }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.exp - Date.now() > 60_000) return this.token.value;
    const now = Math.floor(Date.now() / 1000);
    const aud = this.sa.token_uri ?? 'https://oauth2.googleapis.com/token';
    const unsigned = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64u(JSON.stringify({ iss: this.sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud, iat: now, exp: now + 3600 }))}`;
    const sig = createSign('RSA-SHA256').update(unsigned).sign(this.sa.private_key);
    const res = await this.http(aud, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${b64u(sig)}` }).toString(), signal: AbortSignal.timeout(15_000) });
    const j = await res.json().catch(() => ({})) as { access_token?: string; expires_in?: number };
    if (!res.ok || !j.access_token) throw new Error(`FCM token refused (${res.status})`);
    this.token = { value: j.access_token, exp: Date.now() + Math.min(3300, j.expires_in ?? 3300) * 1000 };
    return j.access_token;
  }

  /** Sends to one device token. 'gone' = FCM does not know the token any more (remove it). */
  async send(token: string, m: PushMessage): Promise<'sent' | 'gone' | 'failed'> {
    const at = await this.accessToken();
    const message = {
      token,
      notification: { title: m.title.slice(0, 120), ...(m.body ? { body: m.body.slice(0, 300) } : {}) },
      data: m.link ? { link: m.link } : {},
      android: { priority: 'HIGH', notification: { channel_id: 'one_default' } }
    };
    const res = await this.http(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.sa.project_id)}/messages:send`, {
      method: 'POST', headers: { authorization: `Bearer ${at}`, 'content-type': 'application/json' }, body: JSON.stringify({ message }), signal: AbortSignal.timeout(15_000) });
    if (res.ok) return 'sent';
    const j = await res.json().catch(() => ({})) as { error?: { status?: string; details?: { errorCode?: string }[] } };
    const code = j.error?.details?.find((d) => d.errorCode)?.errorCode ?? j.error?.status;
    if (res.status === 404 || code === 'UNREGISTERED' || (res.status === 400 && code === 'INVALID_ARGUMENT')) return 'gone';
    return 'failed';
  }
}

/**
 * Sends one notification to the registered phones of the people `sees` allows (the same people who see it in the bell,
 * see notifications/routes.ts). Only people with a phone that allowed push are asked.
 */
export async function pushToPeople(adminPool: Pool, fcm: FcmPush, tenantId: string, m: PushMessage, sees: (userId: string) => Promise<boolean>): Promise<{ sent: number; gone: number }> {
  const devices = (await adminPool.query<{ id: string; user_id: string; fcm_token: string }>(
    `SELECT id, user_id, fcm_token FROM mobile_devices
      WHERE tenant_id=$1 AND fcm_token IS NOT NULL AND revoked_at IS NULL AND coalesce((consent->>'push')::boolean, true)`, [tenantId])).rows;
  const verdict = new Map<string, boolean>();
  let sent = 0, gone = 0;
  for (const d of devices) {
    if (!verdict.has(d.user_id)) verdict.set(d.user_id, await sees(d.user_id).catch(() => false));
    if (!verdict.get(d.user_id)) continue;
    const r = await fcm.send(d.fcm_token, m).catch(() => 'failed' as const);
    if (r === 'sent') sent++;
    if (r === 'gone') { gone++; await adminPool.query('UPDATE mobile_devices SET fcm_token=NULL WHERE id=$1', [d.id]); }
  }
  return { sent, gone };
}
