import { z } from 'zod';
import { HttpError, uuidv7, type CoreClient, type Records, type StoreManager } from '@crm/app-sdk';
import { fromComponents, render, sendComponents, slots, STATUS_TEXT } from './templates.js';

/**
 * WhatsApp from a lead's page (Leads app, 2026-12-17). A lead is not a customer yet: the chat is found by the lead's
 * number. The Leads app calls these only for a lead the person sees (it checks its own "Kya dikhe" first) and signs in
 * who asks; this app keeps WhatsApp's rules:
 * - free text only inside the 24-hour window after the lead last wrote; outside it an APPROVED template;
 * - a number that wrote STOP gets nothing (`number_consents`, also for numbers that are not customers);
 * - offers (MARKETING) only to a number that has written to the business (as for customers).
 * The chat is marked with the lead ("Lead: …" in the WhatsApp inbox), so the team sees whose it is.
 */
export interface LeadChatDeps {
  core: CoreClient; stores: StoreManager;
  sendNow: (tenantId: string) => Promise<unknown>;
  tick: () => Date;
  /** the customer's latest consent (STOP for customers is kept per customer) */
  customerConsent: (rec: Records, customerId: string) => Promise<string | undefined>;
}

const phoneRe = /^\+\d{8,15}$/;
const leadRef = z.object({ phone: z.string().regex(phoneRe), leadId: z.string().uuid(), leadName: z.string().trim().min(1).max(200) });
export const leadThreadBody = leadRef.strict();
export const leadSendBody = leadRef.extend({
  text: z.string().trim().min(1).max(1000).optional(),
  templateId: z.string().regex(/^\d{1,30}$/).optional(),
  values: z.record(z.string().max(40), z.string().max(1000)).default({})
}).strict().refine((b) => !!b.text !== !!b.templateId, 'Send either a text or a template');

/** STOP / START from a number (customers keep theirs per customer too); the latest counts. */
export const numberConsent = async (rec: Records, phone: string) => ((await rec.get('number_consents', phone))?.status as string | undefined) ?? undefined;
export async function setNumberConsent(rec: Records, phone: string, status: 'opted_in' | 'opted_out', at: Date) {
  if (await rec.get('number_consents', phone)) await rec.update('number_consents', { contact_address: phone }, { status, recorded_at: at });
  else await rec.insert('number_consents', { contact_address: phone, status, recorded_at: at });
}

export function leadChat(d: LeadChatDeps) {
  const account = async (tid: string) => {
    const c = (await d.core.connections.list(tid, 'whatsapp')).find((x) => x.secrets.accessToken && x.config.waAccountId);
    return c ? { waAccountId: String(c.config.waAccountId), wabaId: String(c.config.wabaId ?? ''), displayPhone: (c.config.displayPhone as string | undefined) ?? null } : null;
  };
  /** stopped = STOP from this number, or (when it is a customer's chat) from that customer */
  const stopped = async (rec: Records, phone: string, customerId: string | null) =>
    (await numberConsent(rec, phone)) === 'opted_out' || (customerId ? (await d.customerConsent(rec, customerId)) === 'opted_out' : false);

  /** The lead's chat (last 50 messages), whether free text may go now, and the approved templates with their blanks. */
  async function thread(tid: string, raw: unknown, o: { mark?: boolean } = {}) {
    const mark = o.mark !== false;                     // a Helpdesk ticket reads the same chat without marking it as a lead's
    const b = leadThreadBody.parse(raw);
    const a = await account(tid);
    if (!a) return { connected: false };
    const store = await d.stores.forTenant(tid);
    return store.records(async ({ rec }) => {
      const conv = (await rec.find('conversations', { wa_account_id: a.waAccountId, contact_address: b.phone }, { limit: 1 }))[0];
      if (mark && conv && (conv.lead_id !== b.leadId || conv.lead_name !== b.leadName)) await rec.update('conversations', { id: conv.id as string }, { lead_id: b.leadId, lead_name: b.leadName });
      const msgs = conv ? await rec.find('messages', { conversation_id: conv.id as string }, { orderBy: [['created_at', 'desc'], ['id', 'desc']], limit: 50 }) : [];
      const wrote = msgs.some((m) => m.direction === 'in') || (conv ? (await rec.count('messages', { conversation_id: conv.id as string, direction: 'in' })) > 0 : false);
      const tpl = (await rec.find('templates', { status: 'APPROVED' }, { orderBy: [['name', 'asc']], limit: 200 })).map((t) => {
        const draft = fromComponents({ name: t.name as string, language: t.language as string, category: t.category as string, components: typeof t.components === 'string' ? JSON.parse(t.components) : t.components });
        return { id: t.id, name: t.name, language: t.language, category: t.category, slots: slots(draft), preview: render(draft, {}) };
      });
      const fields = await rec.find('template_fields', {});
      const fieldsOf = Object.fromEntries(fields.map((f) => [String(f.id), (typeof f.fields === 'string' ? JSON.parse(f.fields) : f.fields) as Record<string, string>]));
      return {
        connected: true, businessNumber: a.displayPhone,
        conversationId: conv?.id ?? null,
        windowOpen: !!conv?.window_expires_at && new Date(conv.window_expires_at as Date).getTime() > Date.now(),
        windowEndsAt: conv?.window_expires_at ?? null,
        optedOut: await stopped(rec, b.phone, (conv?.customer_id as string | null) ?? null),
        wrote,
        messages: msgs.reverse().map((m) => ({ id: m.id, direction: m.direction, type: m.type, body: m.body ?? null, status: m.status, error: m.error ?? null, at: m.created_at, byUser: m.sent_by ?? null })),
        templates: tpl.map((t) => ({ ...t, fields: fieldsOf[`${a.wabaId}:${t.name}:${t.language}`] ?? {} }))
      };
    });
  }

  /** A text (inside the window) or an approved template to the lead's number, queued and sent now. */
  async function send(tid: string, raw: unknown, userId: string | null, o: { mark?: boolean; fill?: Record<string, string> } = {}) {
    const mark = o.mark !== false;
    const b = leadSendBody.parse(raw);
    const a = await account(tid);
    if (!a) throw new HttpError(422, 'whatsapp_not_connected', 'Connect your WhatsApp number first (App Store → WhatsApp Business).');
    const store = await d.stores.forTenant(tid);
    const id = uuidv7();
    let preview = b.text ?? '';
    await store.records(async ({ rec }) => {
      await rec.lock(`wa-conv:${a.waAccountId}:${b.phone}`);
      let conv = (await rec.find('conversations', { wa_account_id: a.waAccountId, contact_address: b.phone }, { limit: 1, forUpdate: true }))[0];
      if (await stopped(rec, b.phone, (conv?.customer_id as string | null) ?? null)) throw new HttpError(422, 'customer_opted_out', 'This number asked for no messages (STOP).');
      const now = d.tick();
      let template: Record<string, unknown> | null = null;
      if (b.text) {
        if (!conv?.window_expires_at || new Date(conv.window_expires_at as Date).getTime() < Date.now())
          throw new HttpError(422, 'outside_24h_window', `More than 24 hours since this ${mark ? 'lead' : 'customer'} wrote (or they never wrote): send an approved template instead.`);
      } else {
        const t = await rec.get('templates', b.templateId!);
        if (!t) throw new HttpError(404, 'not_found', 'Template not found');
        if (t.status !== 'APPROVED') throw new HttpError(409, 'template_not_approved', `This template is not approved by Meta yet (${STATUS_TEXT[t.status as string] ?? t.status}).`);
        if (t.category === 'MARKETING') {
          const wrote = conv ? (await rec.count('messages', { conversation_id: conv.id as string, direction: 'in' })) > 0 : false;
          if (!wrote) throw new HttpError(422, 'no_marketing_consent', 'Offers (MARKETING templates) go only to numbers that have written to you on WhatsApp. Use a UTILITY template.');
        }
        const draft = fromComponents({ name: t.name as string, language: t.language as string, category: t.category as string, components: typeof t.components === 'string' ? JSON.parse(t.components) : t.components });
        // an automatic message (a Helpdesk rating question): blanks filled from the template's own field choices, else in order
        if (o.fill) {
          const mapRow = (await rec.find('template_fields', {})).find((f) => String(f.id).endsWith(`:${t.name}:${t.language}`));
          const map = (mapRow ? (typeof mapRow.fields === 'string' ? JSON.parse(mapRow.fields) : mapRow.fields) : {}) as Record<string, string>;
          const order = ['customer.name', 'ticket.number', 'order.number', 'business.name'];
          let i = 0;
          for (const sl of slots(draft)) {
            if ((b.values[sl.key] ?? '').trim()) continue;
            const fromMap = map[sl.key] ? o.fill[map[sl.key]!] : undefined;
            let v = fromMap;
            while (!v && i < order.length) v = o.fill[order[i++]!] || undefined;
            b.values[sl.key] = v || '-';
          }
        }
        const missing = slots(draft).filter((s) => !(b.values[s.key] ?? '').trim()).map((s) => s.label);
        if (missing.length) throw new HttpError(422, 'template_values_missing', `Fill in: ${missing.join(', ')}.`);
        preview = render(draft, b.values);
        template = { name: t.name, language: t.language, category: t.category, components: sendComponents(draft, b.values) };
      }
      if (!conv) {
        conv = { id: uuidv7(), wa_account_id: a.waAccountId, contact_address: b.phone, customer_id: null, customer_name: null, state: {}, window_expires_at: null, last_message_at: now, created_at: now, lead_id: mark ? b.leadId : null, lead_name: mark ? b.leadName : null };
        await rec.insert('conversations', conv);
      } else await rec.update('conversations', { id: conv.id as string }, { last_message_at: now, ...(mark ? { lead_id: b.leadId, lead_name: b.leadName } : {}) });
      await rec.insert('messages', { id, conversation_id: conv.id as string, direction: 'out', type: template ? 'template' : 'text', body: preview, status: 'queued', provider_message_id: null,
        error: null, attempts: 0, force_send: false, sent_by: userId, created_at: now, template: template as Record<string, unknown> | null });
    });
    await d.sendNow(tid).catch(() => undefined);
    const row = (await store.records(({ rec }) => rec.get('messages', id)))!;
    return { id, status: row.status, error: row.error ?? null, preview, conversationId: row.conversation_id };
  }

  return { thread, send };
}
