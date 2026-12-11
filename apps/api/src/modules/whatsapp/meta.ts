import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Meta's webhook as core receives it (signature + parsing). Sending is the WhatsApp app's (apps/whatsapp/src/meta.ts).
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
  /** a cart sent from the WhatsApp catalog (type "order"): our product ids as retailer ids, quantities */
  order?: { catalogId: string; items: { retailerId: string; quantity: number }[]; text?: string };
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
          text: m.type === 'text' && typeof m.text?.body === 'string' ? m.text.body : undefined,
          ...(m.type === 'order' && m.order && Array.isArray(m.order.product_items) ? { order: {
            catalogId: String(m.order.catalog_id ?? ''),
            items: (m.order.product_items as any[]).filter((x) => typeof x?.product_retailer_id === 'string').slice(0, 100)
              .map((x) => ({ retailerId: String(x.product_retailer_id).slice(0, 100), quantity: Math.max(0, Math.floor(Number(x.quantity) || 0)) })),
            ...(typeof m.order.text === 'string' ? { text: m.order.text.slice(0, 1000) } : {})
          } } : {})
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
