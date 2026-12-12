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
/** A message template changed at Meta (P40). Routed by the WhatsApp Business Account (entry.id), not by a number. */
export interface TemplateEvent {
  wabaId: string; field: 'status' | 'quality' | 'category'; templateId: string; name?: string; language?: string;
  event?: string; reason?: string | null; detail?: string | null; quality?: string; category?: string;
}
const str = (v: unknown, max: number) => (typeof v === 'string' && v ? v.slice(0, max) : undefined);

/** Tolerant parser: unknown shapes are skipped instead of throwing (Meta adds fields over time). */
export function parseMetaWebhook(body: unknown): { messages: InboundMessage[]; statuses: StatusUpdate[]; templates: TemplateEvent[] } {
  const out = { messages: [] as InboundMessage[], statuses: [] as StatusUpdate[], templates: [] as TemplateEvent[] };
  const b = body as { object?: string; entry?: { id?: string; changes?: { field?: string; value?: any }[] }[] };
  if (b?.object !== 'whatsapp_business_account') return out;
  for (const entry of b.entry ?? []) {
    for (const ch of entry.changes ?? []) {
      const v = ch.value;
      // template changes: message_template_status_update / _quality_update / template_category_update (entry.id = WABA id)
      const kinds: Record<string, TemplateEvent['field']> = { message_template_status_update: 'status', message_template_quality_update: 'quality', template_category_update: 'category' };
      const kind = kinds[String(ch.field)];
      if (kind) {
        const wabaId = String(entry.id ?? ''); const templateId = String(v?.message_template_id ?? '');
        if (!/^\d{5,25}$/.test(wabaId) || !/^\d{1,30}$/.test(templateId)) continue;
        out.templates.push({ wabaId, field: kind, templateId, name: str(v.message_template_name, 512), language: str(v.message_template_language, 20)?.replace('-', '_'),
          ...(kind === 'status' ? { event: str(v.event, 40), reason: str(v.reason, 80) ?? null,
            detail: str(v.rejection_info?.recommendation, 500) ?? str(v.other_info?.description, 500) ?? str(v.other_info?.title, 100) ?? null } : {}),
          ...(kind === 'quality' ? { quality: str(v.new_quality_score, 20) } : {}),
          ...(kind === 'category' ? { category: str(v.new_category, 40) } : {}) });
        continue;
      }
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
