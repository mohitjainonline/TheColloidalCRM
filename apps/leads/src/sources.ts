import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Lead Sources: what each connector receives, turned into one lead shape. Pure functions (no store), tested on their own.
 * Docs checked 2026-12-16 (see docs/lead-providers.md): IndiaMART CRM Pull API (help.indiamart.com, "lms-crm-integration-v2"),
 * Meta lead ads webhooks + retrieval (developers.facebook.com, "webhooks-for-leadgen", "lead-ads/retrieving").
 */

/** What every connector produces before routing and saving. */
export interface IncomingLead {
  name?: string | null; phone?: string | null; email?: string | null; company?: string | null; city?: string | null;
  message?: string | null; productName?: string | null; productId?: string | null; value?: string | null; tags?: string[];
  custom?: Record<string, unknown>; sourceRef?: string | null; at?: Date | null;
}

// ------------------------------------------------------------------ phone / email
/** E.164 for India by default: 10 digits → +91…; 0-prefixed → +91; 91XXXXXXXXXX → +91…; anything with + kept if plausible. */
export function normPhone(v: unknown, defaultCc = '91'): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  let d = s.replace(/\D/g, '');
  if (!d) return null;
  if (s.startsWith('+')) return d.length >= 8 && d.length <= 15 ? `+${d}` : null;
  if (d.startsWith('00')) { d = d.slice(2); return d.length >= 8 && d.length <= 15 ? `+${d}` : null; }
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) return `+${defaultCc}${d}`;
  if (d.length === 12 && d.startsWith(defaultCc)) return `+${d}`;
  return d.length >= 8 && d.length <= 15 ? `+${d}` : null;
}
export function normEmail(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 254 ? s : null;
}
const text = (v: unknown, max = 500): string | null => {
  if (v == null) return null;
  const s = (Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? '' : String(v)).replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};

// ------------------------------------------------------------------ mapping (source field → lead field)
export const TARGETS = ['name', 'phone', 'email', 'company', 'city', 'message', 'product', 'value', 'tags'] as const;
/** The usual names providers and forms use, so most sources need no mapping at all. */
const AUTO: Record<string, (typeof TARGETS)[number]> = {
  name: 'name', full_name: 'name', fullname: 'name', contact_name: 'name', customer_name: 'name', sender_name: 'name', your_name: 'name',
  phone: 'phone', mobile: 'phone', mobile_number: 'phone', phone_number: 'phone', contact_number: 'phone', whatsapp: 'phone', sender_mobile: 'phone', tel: 'phone',
  email: 'email', email_address: 'email', e_mail: 'email', sender_email: 'email',
  company: 'company', company_name: 'company', business_name: 'company', organisation: 'company', organization: 'company', sender_company: 'company', firm: 'company',
  city: 'city', town: 'city', sender_city: 'city', location: 'city',
  message: 'message', comments: 'message', comment: 'message', requirement: 'message', enquiry: 'message', inquiry: 'message', query: 'message', query_message: 'message', details: 'message', description: 'message', notes: 'message',
  product: 'product', product_name: 'product', service: 'product', interested_in: 'product', query_product_name: 'product',
  value: 'value', budget: 'value', amount: 'value', tags: 'tags'
};
const keyOf = (k: string) => k.trim().toLowerCase().replace(/[\s\-.]+/g, '_');

/**
 * Turns a flat object from any source into a lead. `mapping` (from the source's settings) wins; then the usual names;
 * `custom.<key>` targets one of the business's own fields; first + last name are joined. Unknown fields are kept in
 * `custom._extra` (shown on the lead), never lost.
 */
export function mapFields(input: Record<string, unknown>, mapping: Record<string, string> = {}, customKeys: string[] = []): IncomingLead {
  const out: IncomingLead = { custom: {} };
  const extra: Record<string, string> = {};
  const m = Object.fromEntries(Object.entries(mapping).map(([k, v]) => [keyOf(k), v]));
  let first: string | null = null, last: string | null = null;
  for (const [rawKey, raw] of Object.entries(input)) {
    const k = keyOf(rawKey);
    if (raw == null || raw === '') continue;
    const target = m[k] ?? (customKeys.includes(k) ? `custom.${k}` : AUTO[k]);
    if (!target) {
      if (k === 'first_name') { first = text(raw, 100); continue; }
      if (k === 'last_name') { last = text(raw, 100); continue; }
      if (k === 'token' || k === 'signature') continue;
      const t = text(raw, 300); if (t && Object.keys(extra).length < 30) extra[rawKey.slice(0, 60)] = t;
      continue;
    }
    if (target === 'ignore') continue;
    if (target.startsWith('custom.')) { out.custom![target.slice(7)] = Array.isArray(raw) ? raw.map(String).slice(0, 30) : text(raw, 1000); continue; }
    switch (target) {
      case 'name': out.name = text(raw, 160); break;
      case 'phone': out.phone = normPhone(raw) ?? out.phone ?? null; break;
      case 'email': out.email = normEmail(raw) ?? out.email ?? null; break;
      case 'company': out.company = text(raw, 160); break;
      case 'city': out.city = text(raw, 80); break;
      case 'message': out.message = [out.message, text(raw, 2000)].filter(Boolean).join('\n') || null; break;
      case 'product': out.productName = text(raw, 160); break;
      case 'value': { const n = Number(String(raw).replace(/[^\d.]/g, '')); if (Number.isFinite(n) && n > 0) out.value = n.toFixed(2); break; }
      case 'tags': out.tags = (Array.isArray(raw) ? raw : String(raw).split(',')).map((x) => String(x).trim()).filter(Boolean).slice(0, 10); break;
    }
  }
  if (!out.name && (first || last)) out.name = [first, last].filter(Boolean).join(' ');
  if (Object.keys(extra).length) out.custom!._extra = extra;
  return out;
}

/** A body as the webhook sender sent it: JSON (an object, or a list of objects) or form-encoded. */
export function parseBody(raw: string, contentType: string | undefined): Record<string, unknown>[] {
  const ct = (contentType ?? '').toLowerCase();
  const t = raw.trim();
  if (ct.includes('application/x-www-form-urlencoded') || (!ct.includes('json') && t && !t.startsWith('{') && !t.startsWith('['))) {
    const p = new URLSearchParams(t);
    const o: Record<string, unknown> = {};
    for (const [k, v] of p) o[k] = o[k] === undefined ? v : [o[k], v].flat();
    return [o];
  }
  let j: unknown;
  try { j = JSON.parse(t || '{}'); } catch { throw new Error('bad_json'); }
  const flat = (x: unknown): Record<string, unknown> => {
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Error('bad_json');
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(x as Record<string, unknown>)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) o[`${k}_${k2}`] = v2;   // {contact:{name}} → contact_name
      else o[k] = v;
    }
    return o;
  };
  const list = Array.isArray(j) ? j : (j && typeof j === 'object' && Array.isArray((j as { leads?: unknown }).leads) ? (j as { leads: unknown[] }).leads : [j]);
  return list.slice(0, 100).map(flat);
}

// ------------------------------------------------------------------ webhook token + signature
export const newToken = () => randomBytes(24).toString('base64url');
export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
export function sameHash(token: string, hash: string): boolean {
  const a = Buffer.from(hashToken(token)), b = Buffer.from(hash);
  return a.length === b.length && timingSafeEqual(a, b);
}
/**
 * Optional HMAC: header `X-One-Signature: t=<unix seconds>,v1=<hex sha256 HMAC of "<t>.<raw body>">`. A signature older
 * than 5 minutes (or from the future) is refused, so a copied request cannot be sent again later.
 */
export function verifySignature(raw: string, header: string | undefined, secret: string, nowMs = Date.now()): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=') as [string, string]));
  const t = Number(parts.t), v1 = parts.v1;
  if (!Number.isFinite(t) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return false;
  if (Math.abs(nowMs / 1000 - t) > 300) return false;
  const want = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return timingSafeEqual(Buffer.from(want), Buffer.from(v1));
}
export const sign = (raw: string, secret: string, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;

// ------------------------------------------------------------------ CSV
/** RFC 4180 CSV (quotes, "" inside quotes, commas / newlines inside quotes), first row = headers. Up to 5000 rows. */
export function parseCsv(csv: string, maxRows = 5000): { headers: string[]; rows: Record<string, string>[] } {
  const s = csv.replace(/^﻿/, '');
  const recs: string[][] = []; let row: string[] = []; let cell = ''; let q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
      continue;
    }
    if (c === '"' && cell === '') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((x) => x.trim() !== '')) recs.push(row);
      row = [];
      if (recs.length > maxRows) break;
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); if (row.some((x) => x.trim() !== '')) recs.push(row); }
  const headers = (recs.shift() ?? []).map((h) => h.trim()).slice(0, 60);
  return { headers, rows: recs.slice(0, maxRows).map((r) => Object.fromEntries(headers.map((h, i) => [h, (r[i] ?? '').trim()]))) };
}
export const csvCell = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"` : s; };

// ------------------------------------------------------------------ IndiaMART (CRM Pull API)
/**
 * IndiaMART Lead Manager "Pull API" (paid seller plan; the key is made by the seller: Lead Manager → ⋮ → Import/Export
 * Leads → Pull API, and comes by email). GET https://mapi.indiamart.com/wservce/crm/crmListing/v2/?glusr_crm_key=…&start_time=…&end_time=…
 * - times in IST as DD-Mon-YYYYHH:MM:SS; at most 7 days per call; only the last 365 days;
 * - call at most once every 5 minutes (else CODE 429); a wrong key → CODE 401;
 * - always in a lead: UNIQUE_QUERY_ID, QUERY_TYPE, QUERY_TIME, SENDER_NAME, SENDER_MOBILE or SENDER_EMAIL, SENDER_COUNTRY_ISO;
 *   QUERY_MESSAGE often. Other fields (company, city, product) are used when present (not in the docs' guaranteed list).
 */
export const INDIAMART_URL = 'https://mapi.indiamart.com/wservce/crm/crmListing/v2/';
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function indiamartTime(d: Date): string {
  const ist = new Date(d.getTime() + 5.5 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(ist.getUTCDate())}-${MON[ist.getUTCMonth()]}-${ist.getUTCFullYear()}${p(ist.getUTCHours())}:${p(ist.getUTCMinutes())}:${p(ist.getUTCSeconds())}`;
}
export interface IndiamartResult { ok: boolean; code: number; message: string; leads: IncomingLead[] }
export async function indiamartPull(fetchImpl: typeof fetch, key: string, from: Date, to: Date): Promise<IndiamartResult> {
  const start = from.getTime() < to.getTime() - 7 * 86400_000 ? new Date(to.getTime() - 7 * 86400_000) : from;
  const url = `${INDIAMART_URL}?glusr_crm_key=${encodeURIComponent(key)}&start_time=${encodeURIComponent(indiamartTime(start))}&end_time=${encodeURIComponent(indiamartTime(to))}`;
  let j: { CODE?: number; STATUS?: string; MESSAGE?: string; RESPONSE?: Record<string, unknown>[] };
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(20_000), redirect: 'error' });
    j = await r.json() as typeof j;
  } catch { return { ok: false, code: 0, message: 'IndiaMART did not answer', leads: [] }; }
  const code = Number(j.CODE ?? 0);
  if (code !== 200) return { ok: false, code, message: code === 401 ? 'IndiaMART did not accept the Pull API key' : code === 429 ? 'IndiaMART allows one read every 5 minutes' : `IndiaMART answered ${code}`, leads: [] };
  return { ok: true, code, message: '', leads: (j.RESPONSE ?? []).map(indiamartLead) };
}
const QUERY_TYPES: Record<string, string> = { W: 'Direct enquiry', B: 'Buy lead', P: 'Phone call (PNS)', BIZ: 'Catalog view', WA: 'WhatsApp enquiry' };
export function indiamartLead(r: Record<string, unknown>): IncomingLead {
  const qt = text(r.QUERY_TYPE, 10);
  const at = text(r.QUERY_TIME, 40);
  return {
    name: text(r.SENDER_NAME, 160), phone: normPhone(r.SENDER_MOBILE) ?? normPhone(r.SENDER_MOBILE_ALT), email: normEmail(r.SENDER_EMAIL) ?? normEmail(r.SENDER_EMAIL_ALT),
    company: text(r.SENDER_COMPANY, 160), city: text(r.SENDER_CITY, 80), message: text(r.QUERY_MESSAGE, 2000), productName: text(r.QUERY_PRODUCT_NAME, 160),
    sourceRef: text(r.UNIQUE_QUERY_ID, 60), tags: qt ? [QUERY_TYPES[qt] ?? qt] : [],
    at: at ? new Date(`${at.replace(' ', 'T')}+05:30`) : null,
    custom: Object.fromEntries([['_extra', Object.fromEntries(['SENDER_STATE', 'SENDER_ADDRESS', 'QUERY_MCAT_NAME', 'SENDER_COUNTRY_ISO'].filter((k) => r[k]).map((k) => [k, text(r[k], 200)]))]].filter(([, v]) => Object.keys(v as object).length))
  };
}

// ------------------------------------------------------------------ Facebook / Instagram lead ads (Meta)
/**
 * Meta sends `{object:'page', entry:[{changes:[{field:'leadgen', value:{leadgen_id, page_id, form_id, ad_id, created_time}}]}]}`
 * to the platform's webhook; core reads the lead (GET /<leadgen_id>, page token in core's vault) and hands over
 * `field_data: [{name, values: [...]}]`. Instagram lead ads come the same way (through the connected Page).
 */
export function facebookLead(fieldData: { name?: string; values?: unknown[] }[], leadgenId: string, createdTime?: string | null): Record<string, unknown> & { __ref: string } {
  const o: Record<string, unknown> = {};
  for (const f of fieldData.slice(0, 60)) if (f?.name) o[f.name] = Array.isArray(f.values) ? (f.values.length > 1 ? f.values : f.values[0]) : null;
  return { ...o, __ref: leadgenId, ...(createdTime ? { __at: createdTime } : {}) };
}

// ------------------------------------------------------------------ the Lead Sources catalog (cards)
export interface SourceCard { kind: string; name: string; icon: string; group: 'generic' | 'native' | 'via'; how: string; steps: string[]; docs?: string; status: 'ready' | 'needs_meta_review' | 'via_webhook' | 'via_email'; addable: boolean }
export const CATALOG: SourceCard[] = [
  { kind: 'webhook', name: 'Webhook link (website, Pabbly, Zapier, Make, any CRM)', icon: '🔗', group: 'generic', status: 'ready', addable: true,
    how: 'A private link: anything that can send a POST (JSON or a form) creates a lead.',
    steps: ['Press Add: One makes a private link (keep it secret).', 'Paste it in your website form, Pabbly / Zapier / Make step, or the other CRM\'s "send to webhook".', 'Optional: sign each request (X-One-Signature) for extra safety.', 'Send one test: map the fields if names differ.'] },
  { kind: 'csv', name: 'CSV file', icon: '📄', group: 'generic', status: 'ready', addable: true,
    how: 'Upload a spreadsheet (CSV): check the columns, see duplicates, import.',
    steps: ['Save your sheet as CSV (first row: column names).', 'Upload, match the columns to lead fields, check the preview (duplicates are shown), import.'] },
  { kind: 'form', name: 'Your own web form', icon: '📝', group: 'generic', status: 'ready', addable: true,
    how: 'A form made from your own fields: a hosted link to share, or a snippet for your website.',
    steps: ['Leads → Settings → Forms: choose the fields.', 'Share the link (WhatsApp, Instagram bio, QR) or paste the snippet into your website.'] },
  { kind: 'whatsapp', name: 'WhatsApp: messages from new numbers', icon: '💬', group: 'generic', status: 'ready', addable: true,
    how: 'When an unknown number messages your WhatsApp Business number, a lead is made (needs the WhatsApp app).',
    steps: ['Connect your number in the WhatsApp app.', 'Turn this source on.'] },
  { kind: 'email', name: 'Email: make a lead from a mail', icon: '✉️', group: 'generic', status: 'ready', addable: true,
    how: 'In the Email app, press "Make lead" on a mail: the sender, subject and text become a lead.',
    steps: ['Connect your mailbox in the Email app.', 'Turn this source on; open a mail → Make lead.'] },
  { kind: 'indiamart', name: 'IndiaMART', icon: '🛒', group: 'native', status: 'ready', addable: true, docs: 'https://help.indiamart.com/knowledge-base/lms-crm-integration-v2/',
    how: 'One reads your IndiaMART leads every 5 minutes with your Pull API key (paid IndiaMART seller plan).',
    steps: ['IndiaMART seller panel → Lead Manager → ⋮ → Import/Export Leads → Pull API: generate the key (it comes to your email).', 'Paste the key here. New leads come in within 5 minutes; older ones (up to 7 days) on the first read.'] },
  { kind: 'facebook', name: 'Facebook / Instagram lead ads', icon: '📣', group: 'native', status: 'needs_meta_review', addable: true, docs: 'https://developers.facebook.com/docs/graph-api/webhooks/getting-started/webhooks-for-leadgen',
    how: 'Press Connect with Facebook and choose your Page: every lead form filled on Facebook or Instagram becomes a lead in seconds.',
    steps: ['Press Connect with Facebook (Leads → Lead sources) and choose the Page your ads run from.', 'One subscribes the Page to lead forms. Test with Meta\'s Lead Ads Testing Tool.'] },
  { kind: 'google_ads', name: 'Google Ads lead forms', icon: '🔍', group: 'via', status: 'via_webhook', addable: false,
    how: 'Google Ads sends lead form entries to a webhook: use your One webhook link. A one-click connector is planned.',
    steps: ['Add a Webhook link source in One.', 'Google Ads → your lead form asset → Lead delivery → Webhook: paste the link and a key.'] },
  { kind: 'tradeindia', name: 'TradeIndia', icon: '🏭', group: 'via', status: 'via_email', addable: false,
    how: 'Use lead emails (Email app → Make lead) or Pabbly / Zapier with your webhook link. A direct connector is planned.', steps: ['Forward TradeIndia enquiries to your connected mailbox, or connect via Pabbly / Zapier to your webhook link.'] },
  { kind: 'justdial', name: 'JustDial', icon: '📞', group: 'via', status: 'via_email', addable: false,
    how: 'Use JustDial lead emails / SMS forwarding or Pabbly / Zapier with your webhook link. A direct connector is planned.', steps: ['Forward JustDial enquiries to your connected mailbox, or connect via Pabbly / Zapier to your webhook link.'] },
  { kind: 'real_estate', name: 'Housing.com, 99acres, MagicBricks', icon: '🏠', group: 'via', status: 'via_email', addable: false,
    how: 'Property portals send leads by email (and some to a CRM webhook on request): use the Email app or your webhook link.', steps: ['Ask the portal\'s account manager for webhook delivery to your One link, or forward lead emails to your connected mailbox.'] }
];
