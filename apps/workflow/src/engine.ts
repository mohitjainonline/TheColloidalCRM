import { z } from 'zod';

/**
 * The workflow model (N21), pure logic only: what a workflow looks like, which event starts which trigger, how conditions
 * are checked and how {{placeholders}} are filled. Nothing here sends anything.
 */

// ------------------------------------------------------------------ definition
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time as HH:MM');
export const triggerSchema = z.discriminatedUnion('type', [
  // channel-agnostic: WhatsApp, or the business's own messaging tool joined as an External channel (N9b)
  z.object({ type: z.literal('message.in'), channel: z.enum(['any', 'whatsapp', 'external']).default('any') }),
  z.object({ type: z.literal('lead.created') }),
  z.object({ type: z.literal('lead.stage_changed'), stage: z.string().max(40).nullable().default(null) }),
  z.object({ type: z.literal('order.created') }),
  z.object({ type: z.literal('order.status_changed'), to: z.string().max(30).nullable().default(null) }),
  z.object({ type: z.literal('invoice.created') }),
  // days from the due date: -3 = three days before, 0 = on the day, 2 = two days overdue
  z.object({ type: z.literal('invoice.due'), offsetDays: z.number().int().min(-30).max(60).default(-3), at: hhmm.default('10:00') }),
  z.object({ type: z.literal('ticket.created') }),
  z.object({ type: z.literal('ticket.closed') }),
  z.object({ type: z.literal('payment.received') }),
  z.object({ type: z.literal('schedule'), every: z.enum(['day', 'week']), at: hhmm, weekday: z.number().int().min(0).max(6).nullable().default(null) })
]);
export type Trigger = z.infer<typeof triggerSchema>;
export const TRIGGER_TYPES = triggerSchema.options.map((o) => o.shape.type.value);

export const FIELDS = ['message.text', 'message.channel', 'customer.name', 'customer.group', 'customer.city', 'lead.stage', 'lead.source', 'lead.name',
  'order.status', 'order.to', 'ticket.category', 'ticket.status', 'amount', 'time.hour', 'time.weekday'] as const;
export const conditionSchema = z.object({
  // a known field, or lead.custom.<key> (the business's own lead fields)
  field: z.string().max(60).refine((f) => (FIELDS as readonly string[]).includes(f) || /^lead\.custom\.[a-z0-9_]{1,40}$/.test(f), 'Unknown field'),
  op: z.enum(['contains', 'starts_with', 'equals', 'not_equals', 'gt', 'lt', 'in']),
  value: z.string().max(300)
});
export type Condition = z.infer<typeof conditionSchema>;

const text = z.string().trim().min(1).max(1000);
const uuid = z.string().uuid();
export const stepSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('whatsapp_text'), text }),
  // N9b: answer on the channel the message came from (External channel: a signed webhook to the business's tool)
  z.object({ type: z.literal('channel_reply'), text }),
  z.object({ type: z.literal('whatsapp_template'), templateId: uuid.nullable(), values: z.array(z.string().max(300)).max(10).default([]) }),
  z.object({ type: z.literal('email'), subject: z.string().trim().min(1).max(200), text: z.string().trim().min(1).max(5000) }),
  z.object({ type: z.literal('ai_reply'), mode: z.enum(['draft', 'send']).default('draft'), instruction: z.string().max(500).nullable().default(null) }),
  z.object({ type: z.literal('lead_create'), name: z.string().max(160).default('{{customer.name}}'), stage: z.string().max(40).nullable().default(null), assignTo: uuid.nullable().default(null) }),
  z.object({ type: z.literal('lead_update'), stage: z.string().max(40).nullable().default(null), assignTo: uuid.nullable().default(null) }),
  z.object({ type: z.literal('ticket_create'), title: z.string().trim().min(1).max(200) }),
  z.object({ type: z.literal('bell'), title: z.string().trim().min(1).max(120), body: z.string().max(300).nullable().default(null), to: z.enum(['owner_of_subject', 'managers']).default('managers') }),
  z.object({ type: z.literal('webhook'), url: z.string().trim().min(8).max(500) }),
  z.object({ type: z.literal('delay'), minutes: z.number().int().min(1).max(60 * 24 * 30) })
]);
export type Step = z.infer<typeof stepSchema>;

export const workflowBody = z.object({
  name: z.string().trim().min(1).max(120),
  trigger: triggerSchema,
  conditions: z.array(conditionSchema).max(10).default([]),
  steps: z.array(stepSchema).min(1).max(10),
  cooldownHours: z.number().int().min(0).max(24 * 30).default(0),
  maxPerHour: z.number().int().min(1).max(500).default(100),
  enabled: z.boolean().default(false)
}).strict();
export type WorkflowBody = z.infer<typeof workflowBody>;

/** A step needs something the workflow cannot run without (e.g. a WhatsApp template not chosen yet). */
export function missing(steps: Step[]): string | null {
  for (const s of steps) if (s.type === 'whatsapp_template' && !s.templateId) return 'Choose the WhatsApp template first.';
  return null;
}

// ------------------------------------------------------------------ events → triggers
export interface Ctx {
  trigger: string;
  customerId?: string | null; leadId?: string | null; ticketId?: string | null; orderId?: string | null; invoiceId?: string | null;
  amount?: number | null;
  message?: { text: string; channel: string; threadId?: string | null; phone?: string | null };
  order?: { number?: string; status?: string; from?: string; to?: string };
  invoice?: { number?: string; total?: string; due?: string; dueDate?: string };
  ticket?: { number?: string; category?: string; status?: string };
  lead?: Record<string, unknown>;
  customer?: Record<string, unknown>;
  stageChanged?: boolean;
  pay_link?: string;
  [k: string]: unknown;
}
type P = Record<string, unknown>;
const s = (v: unknown) => (v == null ? undefined : String(v));
const n = (v: unknown) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

/** Which trigger types an event can start, and the run's starting context. */
export function fromEvent(type: string, p: P): { types: string[]; ctx: Ctx; subject: string | null; entity: string | null } | null {
  switch (type) {
    case 'whatsapp.message_in': case 'channel.message_in':
      return { types: ['message.in'], ctx: { trigger: 'message.in', customerId: s(p.customerId) ?? null, message: { text: String(p.text ?? ''), channel: type === 'whatsapp.message_in' ? 'whatsapp' : String(p.channel ?? 'external'),
          ...(type === 'channel.message_in' ? { threadId: s(p.threadId) ?? null, phone: s(p.phone) ?? null } : {}) },
        ...(type === 'channel.message_in' && s(p.leadId) ? { leadId: s(p.leadId) } : {}) },
        subject: s(p.customerId) ?? s(p.phone) ?? null, entity: s(p.customerId) ?? null };
    case 'lead.created':
      return { types: ['lead.created'], ctx: { trigger: 'lead.created', leadId: s(p.leadId) }, subject: s(p.leadId) ?? null, entity: s(p.leadId) ?? null };
    case 'lead.updated': case 'lead.won': {
      const fields = Array.isArray(p.fields) ? p.fields.map(String) : [];
      if (type === 'lead.updated' && !fields.includes('stage')) return null;
      return { types: ['lead.stage_changed'], ctx: { trigger: 'lead.stage_changed', leadId: s(p.leadId), stageChanged: true }, subject: s(p.leadId) ?? null, entity: s(p.leadId) ?? null };
    }
    case 'order.created':
      return { types: ['order.created'], ctx: { trigger: 'order.created', orderId: s(p.orderId), customerId: s(p.customerId) ?? null, amount: n(p.total), order: { number: s(p.orderNo), status: s(p.status) } },
        subject: s(p.customerId) ?? null, entity: s(p.orderId) ?? null };
    case 'order.status_changed':
      return { types: ['order.status_changed'], ctx: { trigger: 'order.status_changed', orderId: s(p.orderId), customerId: s(p.customerId) ?? null, order: { number: s(p.orderNo), status: s(p.to), from: s(p.from), to: s(p.to) } },
        subject: s(p.customerId) ?? null, entity: s(p.orderId) ?? null };
    case 'invoice.created':
      return { types: ['invoice.created'], ctx: { trigger: 'invoice.created', invoiceId: s(p.invoiceId), orderId: s(p.orderId), customerId: s(p.customerId) ?? null, amount: n(p.total), invoice: { number: s(p.invoiceNo), total: s(p.total) } },
        subject: s(p.customerId) ?? null, entity: s(p.invoiceId) ?? null };
    case 'payment.received':
      return { types: ['payment.received'], ctx: { trigger: 'payment.received', customerId: s(p.customerId) ?? null, amount: n(p.amount) }, subject: s(p.customerId) ?? null, entity: s(p.paymentId) ?? null };
    case 'ticket.created':
      return { types: ['ticket.created'], ctx: { trigger: 'ticket.created', ticketId: s(p.ticketId), customerId: s(p.customerId) ?? null, ticket: { number: s(p.number), category: s(p.category), status: 'new' } },
        subject: s(p.customerId) ?? s(p.ticketId) ?? null, entity: s(p.ticketId) ?? null };
    case 'ticket.solved':
      return { types: ['ticket.closed'], ctx: { trigger: 'ticket.closed', ticketId: s(p.ticketId), customerId: s(p.customerId) ?? null, ticket: { number: s(p.number), status: s(p.status) } },
        subject: s(p.customerId) ?? s(p.ticketId) ?? null, entity: s(p.ticketId) ?? null };
  }
  return null;
}

/** Trigger options that narrow an event (stage, order status, channel). Checked once the context is filled. */
export function triggerFits(t: Trigger, c: Ctx): boolean {
  if (t.type === 'message.in') return t.channel === 'any' || c.message?.channel === t.channel;
  if (t.type === 'lead.stage_changed') return !t.stage || String(c.lead?.stage ?? '') === t.stage;
  if (t.type === 'order.status_changed') return !t.to || c.order?.to === t.to;
  return true;
}

// ------------------------------------------------------------------ time (the business's time zone)
export function localParts(now: Date, timeZone: string) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
  const o = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${o.year}-${o.month}-${o.day}`, hhmm: `${o.hour}:${o.minute}`, hour: Number(o.hour), weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday!) };
}
export const addDays = (date: string, d: number) => { const x = new Date(`${date}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + d); return x.toISOString().slice(0, 10); };

/** Schedule (and invoice.due) triggers: the slot due now, if it has not fired yet ("yyyy-mm-dd HH:MM"). */
export function dueSlot(t: Trigger, now: Date, timeZone: string, lastFired: string | null): string | null {
  if (t.type !== 'schedule' && t.type !== 'invoice.due') return null;
  const l = localParts(now, timeZone);
  if (t.type === 'schedule' && t.every === 'week' && l.weekday !== (t.weekday ?? 1)) return null;
  if (l.hhmm < t.at) return null;                         // later today
  const slot = `${l.date} ${t.at}`;
  return lastFired === slot ? null : slot;
}

// ------------------------------------------------------------------ conditions + placeholders
export function valueOf(c: Ctx, path: string): unknown {
  let v: unknown = c;
  for (const k of path.split('.')) { if (v == null || typeof v !== 'object') return undefined; v = (v as P)[k]; }
  return v;
}
export function check(cond: Condition, c: Ctx): boolean {
  const raw = valueOf(c, cond.field);
  const a = raw == null ? '' : Array.isArray(raw) ? raw.map(String).join(',').toLowerCase() : String(raw).toLowerCase();
  const b = cond.value.trim().toLowerCase();
  switch (cond.op) {
    case 'contains': return b.split('|').map((x) => x.trim()).filter(Boolean).some((w) => a.includes(w));     // "price|rate" = any of
    case 'starts_with': return b.split('|').map((x) => x.trim()).filter(Boolean).some((w) => a.trimStart().startsWith(w));
    case 'equals': return Array.isArray(raw) ? raw.map((x) => String(x).toLowerCase()).includes(b) : a === b;
    case 'not_equals': return Array.isArray(raw) ? !raw.map((x) => String(x).toLowerCase()).includes(b) : a !== b;
    case 'in': return b.split(',').map((x) => x.trim()).includes(a);
    case 'gt': case 'lt': { const x = Number(raw); const y = Number(cond.value); if (raw == null || Number.isNaN(x) || Number.isNaN(y)) return false; return cond.op === 'gt' ? x > y : x < y; }
  }
}
export const allHold = (conds: Condition[], c: Ctx) => conds.every((x) => check(x, c));

/** {{customer.name}}, {{order.number}}, {{invoice.number}}, {{invoice.due}}, {{pay_link}}, {{lead.name}}, {{message.text}}, {{ticket.number}} … */
export function fill(tpl: string, c: Ctx): string {
  return tpl.replace(/\{\{\s*([a-z_]+(?:\.[a-z0-9_]+)*)\s*\}\}/gi, (_, k: string) => { const v = valueOf(c, k); return v == null || typeof v === 'object' ? '' : String(v); });
}
export const usesPayLink = (steps: Step[]) => JSON.stringify(steps).includes('{{pay_link}}');

// ------------------------------------------------------------------ recipes (one click, no AI)
export interface Recipe { key: string; title: string; why: string; body: WorkflowBody }
export const RECIPES: Recipe[] = [
  { key: 'order_rating', title: 'Order delivered → ask for a rating next day', why: 'Happy customers leave ratings; unhappy ones tell you before they tell others.',
    body: { name: 'Rating after delivery', trigger: { type: 'order.status_changed', to: 'delivered' }, conditions: [], cooldownHours: 24, maxPerHour: 100, enabled: false,
      steps: [{ type: 'delay', minutes: 24 * 60 }, { type: 'whatsapp_template', templateId: null, values: ['{{customer.name}}', '{{order.number}}'] }] } },
  { key: 'invoice_reminder', title: 'Invoice due in 3 days → payment reminder with pay link', why: 'A polite reminder before the due date gets paid faster.',
    body: { name: 'Payment reminder (3 days before)', trigger: { type: 'invoice.due', offsetDays: -3, at: '10:00' }, conditions: [], cooldownHours: 24, maxPerHour: 100, enabled: false,
      steps: [{ type: 'whatsapp_template', templateId: null, values: ['{{customer.name}}', '{{invoice.number}}', '{{invoice.due}}', '{{pay_link}}'] }] } },
  { key: 'lead_welcome', title: 'New lead → bell for the salesperson + welcome WhatsApp', why: 'The first reply in minutes wins most leads.',
    body: { name: 'Welcome new lead', trigger: { type: 'lead.created' }, conditions: [], cooldownHours: 24, maxPerHour: 100, enabled: false,
      steps: [{ type: 'bell', title: 'New lead: {{lead.name}}', body: 'Source: {{lead.source}}. Call or message them now.', to: 'owner_of_subject' },
        { type: 'whatsapp_template', templateId: null, values: ['{{lead.name}}'] }] } },
  { key: 'price_reply', title: 'WhatsApp message with "price" or "rate" → send the price list', why: 'Answers the most common question at any hour (inside WhatsApp\'s 24-hour window).',
    body: { name: 'Price list reply', trigger: { type: 'message.in', channel: 'any' }, conditions: [{ field: 'message.text', op: 'contains', value: 'price|rate|daam|kitne ka' }], cooldownHours: 6, maxPerHour: 100, enabled: false,
      steps: [{ type: 'whatsapp_text', text: 'Namaste {{customer.name}}! Our price list: (write your prices here). Reply with the item name to order.' }] } },
  { key: 'ticket_rating', title: 'Ticket closed → ask for a rating', why: 'Know if the problem was really solved.',
    body: { name: 'Rating after ticket', trigger: { type: 'ticket.closed' }, conditions: [], cooldownHours: 24, maxPerHour: 100, enabled: false,
      steps: [{ type: 'whatsapp_text', text: 'Hi {{customer.name}}, your ticket {{ticket.number}} is solved. How did we do? Reply 1 (bad) to 5 (great).' }] } }
];
