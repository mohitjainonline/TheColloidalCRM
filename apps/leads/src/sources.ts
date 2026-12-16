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
/**
 * The Lead Sources marketplace. `status`: 'ready' = a direct connector (add it here), 'needs_meta_review' = ready but
 * waits for Meta's review of One's app, 'guide' = no official self-serve way found (2026-12-16): the card shows how to
 * bring its leads in through the webhook link, the email rules or Pabbly / Zapier. `docs` only for pages we read.
 */
export type SourceGroup = 'generic' | 'marketplace' | 'ads' | 'property' | 'calls' | 'forms';
export interface SourceCard { kind: string; name: string; icon: string; group: SourceGroup; how: string; steps: string[]; docs?: string; status: 'ready' | 'needs_meta_review' | 'guide'; addable: boolean; via?: string }
export const GROUPS: [SourceGroup, string][] = [['generic', 'Works with everything'], ['marketplace', 'B2B marketplaces'], ['ads', 'Ads and social'], ['property', 'Property portals'], ['calls', 'Calls (missed / incoming)'], ['forms', 'Forms and automation tools']];
const viaHook = (where: string) => ['Add a "Webhook link" source in One and copy its link.', where, 'Send one test, then match any field names that differ (Settings on the source).'];
const viaMail = (who: string) => ['Connect your mailbox in the Email app.', `Add "Lead emails (rules)" here and turn on ${who}.`, 'New enquiry mails become leads; a mail without a phone or email waits in "To check".'];
export const CATALOG: SourceCard[] = [
  // works with everything
  { kind: 'webhook', name: 'Webhook link (website, Pabbly, Zapier, Make, any CRM)', icon: '🔗', group: 'generic', status: 'ready', addable: true,
    how: 'A private link: anything that can send a POST (JSON or a form) creates a lead.',
    steps: ['Press Add: One makes a private link (keep it secret).', 'Paste it in your website form, Pabbly / Zapier / Make step, or the other CRM\'s "send to webhook".', 'Optional: sign each request (X-One-Signature) for extra safety.', 'Send one test: map the fields if names differ.'] },
  { kind: 'email_rules', name: 'Lead emails (rules)', icon: '📨', group: 'generic', status: 'ready', addable: true,
    how: 'Enquiry mails from portals (IndiaMART, JustDial, 99acres, MagicBricks, Housing…) or any sender you choose become leads by themselves.',
    steps: ['Connect your mailbox in the Email app.', 'Add this source and choose which mails count (a portal, a sender, words in the subject).', 'One reads name, phone, email, city and requirement from the mail. Unclear mails wait in "To check".'] },
  { kind: 'csv', name: 'CSV file', icon: '📄', group: 'generic', status: 'ready', addable: true,
    how: 'Upload a spreadsheet (CSV): check the columns, see duplicates, import.',
    steps: ['Save your sheet as CSV (first row: column names).', 'Upload, match the columns to lead fields, check the preview (duplicates are shown), import.'] },
  { kind: 'form', name: 'Your own web form', icon: '📝', group: 'generic', status: 'ready', addable: true,
    how: 'A form made from your own fields: a hosted link to share, or a snippet for your website.',
    steps: ['Leads → Settings → Forms: choose the fields.', 'Share the link (WhatsApp, Instagram bio, QR) or paste the snippet into your website.'] },
  { kind: 'whatsapp', name: 'WhatsApp: messages from new numbers', icon: '💬', group: 'generic', status: 'ready', addable: true,
    how: 'When an unknown number messages your WhatsApp Business number, a lead is made (needs the WhatsApp app).',
    steps: ['Connect your number in the WhatsApp app.', 'Turn this source on.'] },
  { kind: 'email', name: 'Email: make a lead from one mail', icon: '✉️', group: 'generic', status: 'ready', addable: true,
    how: 'In the Email app, press "Make lead" on a mail: the sender, subject and text become a lead.',
    steps: ['Connect your mailbox in the Email app.', 'Turn this source on; open a mail → Make lead.'] },
  // B2B marketplaces
  { kind: 'indiamart_push', name: 'IndiaMART (real time)', icon: '🛒', group: 'marketplace', status: 'ready', addable: true, docs: 'https://help.indiamart.com/knowledge-base/integration-of-indiamarts-lead-manager-crm-push-api-with-third-party-crms-real-time-push-of-leads/',
    how: 'IndiaMART sends each new enquiry to your One link the moment it comes (Push API, paid seller plan).',
    steps: ['Press Add: One makes a private link.', 'IndiaMART seller panel → Lead Manager → CRM Integration → Push API → choose "Other", paste the link as the Webhook Listener URL, confirm with the OTP.', 'Use IndiaMART\'s test option: the lead shows here within seconds.'] },
  { kind: 'indiamart', name: 'IndiaMART (every 5 minutes)', icon: '🛒', group: 'marketplace', status: 'ready', addable: true, docs: 'https://help.indiamart.com/knowledge-base/lms-crm-integration-v2/',
    how: 'One reads your IndiaMART leads every 5 minutes with your Pull API key (paid IndiaMART seller plan). Use this if you cannot set up the real-time link.',
    steps: ['IndiaMART seller panel → Lead Manager → ⋮ → Import/Export Leads → Pull API: generate the key (it comes to your email).', 'Paste the key here. New leads come in within 5 minutes; older ones (up to 7 days) on the first read.'] },
  { kind: 'justdial', name: 'JustDial', icon: '📞', group: 'marketplace', status: 'ready', addable: true,
    how: 'JustDial sends your enquiries to your One link. JustDial has no self-serve screen: their team switches it on for you (paid listing).',
    steps: ['Press Add: One makes a private link.', 'Send the link to your JustDial account manager and ask them to deliver leads to it.', 'When the first lead comes, check the fields (Settings on the source). Or use "Lead emails (rules)" with JustDial mails.'] },
  { kind: 'tradeindia', name: 'TradeIndia', icon: '🏭', group: 'marketplace', status: 'guide', addable: false, via: 'email / Pabbly',
    how: 'TradeIndia shows a "My Inquiry API" in the seller panel but publishes no documentation for it, so One has no direct connector yet. Bring the leads in by email rules or Pabbly / Zapier.',
    steps: [...viaMail('TradeIndia'), 'Or: Pabbly / Zapier TradeIndia trigger → your One webhook link.'] },
  { kind: 'exportersindia', name: 'ExportersIndia', icon: '🌐', group: 'marketplace', status: 'guide', addable: false, via: 'email',
    how: 'No public lead API found. Enquiry mails can become leads by themselves.', steps: viaMail('ExportersIndia') },
  { kind: 'sulekha', name: 'Sulekha', icon: '🧰', group: 'marketplace', status: 'guide', addable: false, via: 'email',
    how: 'No public lead API found. Enquiry mails can become leads by themselves.', steps: viaMail('Sulekha') },
  // ads and social
  { kind: 'facebook', name: 'Facebook / Instagram lead ads', icon: '📣', group: 'ads', status: 'needs_meta_review', addable: true, docs: 'https://developers.facebook.com/docs/graph-api/webhooks/getting-started/webhooks-for-leadgen',
    how: 'Press Connect with Facebook and choose your Page: every lead form filled on Facebook or Instagram becomes a lead in seconds.',
    steps: ['Press Connect with Facebook (Leads → Lead sources) and choose the Page your ads run from.', 'One subscribes the Page to lead forms. Test with Meta\'s Lead Ads Testing Tool.'] },
  { kind: 'google_ads', name: 'Google Ads lead forms', icon: '🔍', group: 'ads', status: 'ready', addable: true, docs: 'https://developers.google.com/google-ads/webhook/docs/overview',
    how: 'Google Ads sends every lead form entry to your One link with your key (Google\'s own webhook).',
    steps: ['Press Add: One makes a link and a key.', 'Google Ads → your lead form asset → Lead delivery (webhook): paste the link as the webhook URL and the key as the key.', 'Press "Send test data" in Google Ads: One checks it (a test is not saved as a lead).'] },
  { kind: 'linkedin', name: 'LinkedIn lead gen forms', icon: '💼', group: 'ads', status: 'guide', addable: false, via: 'Zapier / Pabbly', docs: 'https://learn.microsoft.com/en-us/linkedin/marketing/lead-sync/getting-access-leadsync',
    how: 'LinkedIn\'s Lead Sync API needs a separate approval of One by LinkedIn (verified company page, review). Until then: Zapier / Pabbly LinkedIn trigger → your One webhook link.',
    steps: viaHook('Zapier or Pabbly: trigger "New lead gen form response" (LinkedIn) → action "Webhook / POST" to your One link.') },
  // property portals
  { kind: 'portals', name: '99acres, MagicBricks, Housing.com, NoBroker, Square Yards', icon: '🏠', group: 'property', status: 'guide', addable: false, via: 'email / webhook on request',
    how: 'Property portals mail every enquiry, and deliver to a CRM link only when their account manager sets it up (no self-serve API found). Both work with One.',
    steps: [...viaMail('the portals you use'), 'Or: send your One webhook link to the portal\'s account manager and ask for webhook delivery; match the fields after the first lead.'] },
  // calls
  { kind: 'call', name: 'Call tracking: Exotel, MyOperator, Knowlarity, Servetel', icon: '☎️', group: 'calls', status: 'ready', addable: true, docs: 'https://developer.exotel.com/docs/app-bazaar/passthru-applet-guide',
    how: 'Every call (or missed call) on your business number becomes a lead with the caller\'s number; a caller already known joins their lead.',
    steps: ['Press Add and choose your provider: One makes a private link.', 'Exotel: in your call flow add a Passthru applet with the link (async). MyOperator: webhooks → add the link (after-call). Knowlarity / Servetel / others: add the link as the call webhook, and tell One which field has the caller\'s number if needed.', 'Make a test call.'] },
  // forms and automation tools
  { kind: 'typeform', name: 'Typeform', icon: '🟣', group: 'forms', status: 'ready', addable: true, docs: 'https://www.typeform.com/developers/webhooks/',
    how: 'Each Typeform response becomes a lead; questions are matched by their titles (name, phone, email…).',
    steps: ['Press Add: One makes a private link.', 'Typeform → your form → Connect → Webhooks → Add a webhook: paste the link and turn it on.', 'Press "Send test request" in Typeform, then check the fields here.'] },
  { kind: 'wordpress', name: 'WordPress (Contact Form 7, WPForms, Elementor)', icon: '🧩', group: 'forms', status: 'guide', addable: false, via: 'webhook link',
    how: 'Use the form plugin\'s webhook option (or Pabbly / Zapier) to send each entry to your One link.',
    steps: viaHook('Elementor Pro: form → Actions After Submit → Webhook. WPForms: Webhooks add-on. Contact Form 7: a webhook plugin. Paste your One link.') },
  { kind: 'google_forms', name: 'Google Forms / Jotform', icon: '📋', group: 'forms', status: 'guide', addable: false, via: 'webhook link',
    how: 'Jotform has a Webhooks setting; Google Forms needs Pabbly / Zapier (or an Apps Script) to send entries to your One link.',
    steps: viaHook('Jotform: Settings → Integrations → Webhooks → paste your One link. Google Forms: Pabbly / Zapier "New response" → POST to your One link.') },
  { kind: 'pabbly', name: 'Pabbly Connect / Zapier / Make', icon: '⚙️', group: 'forms', status: 'guide', addable: false, via: 'webhook link',
    how: 'Any app these tools support (thousands) can send leads to One: use their "Webhook / POST" action with your One link.',
    steps: viaHook('In Pabbly / Zapier / Make: your trigger (new lead in X) → action "API / Webhook POST" → your One link, body as JSON (name, phone, email, product, city, message).') }
];
