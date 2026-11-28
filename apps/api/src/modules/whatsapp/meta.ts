import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Everything specific to Meta's WhatsApp Cloud API lives in this file (connector adapter).
 * Written from Meta's documented webhook/Graph API contract; re-verify against the CURRENT Meta docs
 * (field names, API version, policies) before going live. Keep the rest of the app provider-neutral.
 */

/** X-Hub-Signature-256: "sha256=" + HMAC-SHA256(rawBody, app secret). Constant-time compare. */
export function verifyMetaSignature(rawBody: string, header: string | string[] | undefined, appSecret: string): boolean {
  if (typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const expected = Buffer.from(createHmac('sha256', appSecret).update(rawBody).digest('hex'));
  const got = Buffer.from(header.slice(7));
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export interface InboundMessage {
  id: string;                  // wamid – globally unique, our dedupe key
  from: string;                // sender wa_id (digits, no '+')
  phoneNumberId: string;       // which business number received it → tenant routing
  profileName?: string;
  type: string;
  text?: string;
}
export interface StatusUpdate { phoneNumberId: string; id: string; status: 'sent' | 'delivered' | 'read' | 'failed'; errorTitle?: string }

/** Tolerant parser: unknown shapes are skipped instead of throwing (Meta adds fields over time). */
export function parseMetaWebhook(body: unknown): { messages: InboundMessage[]; statuses: StatusUpdate[] } {
  const out = { messages: [] as InboundMessage[], statuses: [] as StatusUpdate[] };
  const b = body as { object?: string; entry?: { changes?: { field?: string; value?: any }[] }[] };
  if (b?.object !== 'whatsapp_business_account') return out;
  for (const entry of b.entry ?? []) {
    for (const ch of entry.changes ?? []) {
      const v = ch.value;
      const phoneNumberId = v?.metadata?.phone_number_id;
      if (typeof phoneNumberId !== 'string') continue;
      const names = new Map<string, string>((v.contacts ?? []).map((c: any) => [String(c.wa_id), String(c.profile?.name ?? '')]));
      for (const m of v.messages ?? []) {
        if (typeof m?.id !== 'string' || typeof m?.from !== 'string') continue;
        out.messages.push({
          id: m.id, from: m.from, phoneNumberId, profileName: names.get(m.from) || undefined, type: String(m.type ?? 'unknown'),
          text: m.type === 'text' && typeof m.text?.body === 'string' ? m.text.body : undefined
        });
      }
      for (const s of v.statuses ?? []) {
        if (typeof s?.id !== 'string' || !['sent', 'delivered', 'read', 'failed'].includes(s.status)) continue;
        out.statuses.push({ phoneNumberId, id: s.id, status: s.status, errorTitle: s.errors?.[0]?.title });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- outbound
export class TransientSendError extends Error {}   // network / 429 / 5xx: retry later
export class PermanentSendError extends Error {}   // 4xx: do not retry

export interface WhatsAppSender {
  sendText(a: { accessToken: string; phoneNumberId: string; to: string; body: string }): Promise<{ messageId: string }>;
}

export class MetaGraphSender implements WhatsAppSender {
  constructor(private readonly version: string, private readonly fetchImpl: typeof fetch = fetch) {}

  async sendText(a: { accessToken: string; phoneNumberId: string; to: string; body: string }): Promise<{ messageId: string }> {
    let res: Response;
    try {
      res = await this.fetchImpl(`https://graph.facebook.com/${this.version}/${encodeURIComponent(a.phoneNumberId)}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${a.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: a.to, type: 'text', text: { body: a.body, preview_url: false } }),
        signal: AbortSignal.timeout(10_000)
      });
    } catch {
      throw new TransientSendError('network error or timeout');
    }
    if (res.status === 429 || res.status >= 500) throw new TransientSendError(`provider status ${res.status}`);
    const json = (await res.json().catch(() => ({}))) as { messages?: { id?: string }[]; error?: { message?: string; code?: number } };
    if (!res.ok) throw new PermanentSendError(json.error?.message?.slice(0, 200) ?? `provider status ${res.status}`);
    const id = json.messages?.[0]?.id;
    if (!id) throw new PermanentSendError('provider returned no message id');
    return { messageId: id };
  }
}
