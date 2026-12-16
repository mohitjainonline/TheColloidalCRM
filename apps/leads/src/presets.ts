import { indiamartLead, mapFields, normEmail, normPhone, type IncomingLead } from './sources.js';

/**
 * Native connectors that arrive as a request on the source's private link (the same token link as "Webhook link", but
 * read in that provider's own shape), and lead emails read from the Email app. Pure functions, tested on their own.
 * Docs checked 2026-12-16 (docs/lead-providers.md): Google Ads lead form webhook (developers.google.com/google-ads/webhook),
 * IndiaMART CRM Push API (help.indiamart.com), Exotel Passthru (developer.exotel.com), MyOperator webhooks
 * (support.myoperator.com), Typeform webhooks (typeform.com/developers/webhooks).
 */
export const HOOK_KINDS = ['webhook', 'google_ads', 'indiamart_push', 'call', 'justdial', 'typeform'] as const;
export type HookKind = (typeof HOOK_KINDS)[number];
export const isHookKind = (k: unknown): k is HookKind => HOOK_KINDS.includes(k as HookKind);

export interface PresetResult {
  leads: IncomingLead[];
  /** a provider's test request (e.g. Google Ads "Send test data"): checked and answered, nothing saved */
  test?: boolean;
  /** the provider's own key (Google Ads `google_key`), when it carries one */
  providerKey?: string | null;
}

const str = (v: unknown, max = 500): string | null => {
  if (v == null || typeof v === 'object') return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};
const json = (raw: string): unknown => { try { return JSON.parse(raw); } catch { throw new Error('bad_json'); } };
const form = (raw: string): Record<string, string> => Object.fromEntries(new URLSearchParams(raw.trim()));
const isJson = (raw: string, ct?: string | null) => (ct ?? '').toLowerCase().includes('json') || /^\s*[{[]/.test(raw);

// ------------------------------------------------------------------ Google Ads lead form assets (webhook)
/**
 * Google POSTs JSON: `lead_id`, `api_version`, `form_id`, `campaign_id`, `gcl_id`, `adgroup_id`, `creative_id`,
 * `google_key` (the key the advertiser typed in Google Ads), `is_test`, and `user_column_data: [{column_id, string_value,
 * column_name (deprecated)}]` with only the fields the form asked. Unknown fields are ignored (Google may add some).
 * column_id values from Google's reference: FULL_NAME, FIRST_NAME, LAST_NAME, EMAIL, PHONE_NUMBER, PHONE_NUMBER_VERIFIED,
 * POSTAL_CODE, STREET_ADDRESS, COMPANY_NAME, JOB_TITLE, WORK_EMAIL, WORK_PHONE; others (custom questions) keep their name.
 */
const GOOGLE_COLS: Record<string, string> = {
  FULL_NAME: 'name', FIRST_NAME: 'first_name', LAST_NAME: 'last_name', EMAIL: 'email', WORK_EMAIL: 'email', PHONE_NUMBER: 'phone', PHONE_NUMBER_VERIFIED: 'phone',
  WORK_PHONE: 'phone', COMPANY_NAME: 'company', CITY: 'city'
};
export function googleAds(raw: string): PresetResult {
  const j = json(raw) as Record<string, unknown>;
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('bad_json');
  const flat: Record<string, unknown> = {};
  for (const c of Array.isArray(j.user_column_data) ? (j.user_column_data as Record<string, unknown>[]).slice(0, 60) : []) {
    const id = str(c?.column_id, 60); const v = str(c?.string_value, 1000);
    if (!v) continue;
    const key = (id && GOOGLE_COLS[id]) ?? str(c?.column_name, 60) ?? id ?? 'field';
    if (key === 'phone' && flat.phone) continue;   // the first phone wins (verified / work phones are extra)
    if (key === 'email' && flat.email) continue;
    flat[key] = v;
  }
  const lead = mapFields(flat);
  lead.sourceRef = str(j.lead_id, 80);
  const extra = Object.fromEntries((['form_id', 'campaign_id', 'adgroup_id', 'gcl_id'] as const).filter((k) => j[k] != null).map((k) => [k, String(j[k]).slice(0, 80)]));
  lead.custom = { ...(lead.custom ?? {}), _extra: { ...((lead.custom?._extra as object) ?? {}), ...extra } };
  lead.tags = ['Google Ads'];
  return { leads: [lead], test: j.is_test === true || j.is_test === 'true', providerKey: str(j.google_key, 200) };
}

// ------------------------------------------------------------------ IndiaMART CRM Push API (real time)
/**
 * IndiaMART Lead Manager → CRM Integration → Push API (seller sets the webhook listener URL, confirms by OTP). Each
 * request is one lead: `{CODE: 200, STATUS: 'SUCCESS', RESPONSE: {UNIQUE_QUERY_ID, QUERY_TYPE, QUERY_TIME, SENDER_NAME,
 * SENDER_MOBILE, SENDER_EMAIL, QUERY_MESSAGE, …}}` — the same lead fields as the Pull API, read by indiamartLead.
 */
export function indiamartPush(raw: string): PresetResult {
  const j = json(raw) as Record<string, unknown>;
  const r = j && typeof j === 'object' ? (j.RESPONSE ?? j.response ?? j) : null;
  const list = Array.isArray(r) ? r : [r];
  const leads = list.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object').slice(0, 50).map((x) => {
    const l = indiamartLead(x);
    l.tags = [...(l.tags ?? []), 'IndiaMART'];
    return l;
  });
  return { leads };
}

// ------------------------------------------------------------------ call tracking (missed / incoming calls)
/**
 * A call from a cloud telephony number becomes a lead (the caller's number; dedupe joins it to an existing lead).
 * Exotel: Passthru applet calls the URL with CallSid, CallFrom, CallTo (query string or form). MyOperator (2025 JSON
 * webhooks): `_cl` caller with country code, `_cr` without, `_ai` call id, `_ev` event, `_cm` contact name; older
 * in-call webhooks use `caller_number`. Knowlarity / Servetel / others: the field names are chosen in their panel —
 * the usual names below are tried, and the source's mapping can name the caller field.
 */
const CALLER = ['CallFrom', 'From', 'caller_number', '_cl', '_cr', 'caller_id', 'callerid', 'customer_number', 'caller', 'msisdn', 'mobile', 'phone', 'from'];
const CALLED = ['CallTo', 'To', 'DialWhomNumber', 'called_number', 'dialed_number', 'did', 'virtual_number', 'to'];
const CALL_REF = ['CallSid', '_ai', 'call_id', 'callid', 'uuid', 'call_uuid', 'id'];
const CALL_STATUS = ['DialCallStatus', 'Status', 'CallStatus', 'call_status', '_st', 'status', 'event', '_ev'];
const firstOf = (o: Record<string, unknown>, keys: string[]) => { for (const k of keys) { const v = str(o[k], 120); if (v) return v; } return null; };
export function callHook(raw: string, ct: string | null, query: Record<string, string> = {}, provider = 'other', callerField?: string | null): PresetResult {
  let o: Record<string, unknown> = { ...query };
  if (raw.trim()) {
    if (isJson(raw, ct)) {
      const j = json(raw) as Record<string, unknown>;
      const inner = j && typeof j === 'object' ? (typeof j.myoperator === 'string' ? (() => { try { return JSON.parse(j.myoperator as string); } catch { return {}; } })() : j) : {};
      o = { ...o, ...(inner as Record<string, unknown>) };
    } else o = { ...o, ...form(raw) };
  }
  const phone = normPhone(callerField ? o[callerField] : firstOf(o, CALLER));
  if (!phone) return { leads: [] };
  const called = firstOf(o, CALLED);
  const status = firstOf(o, CALL_STATUS);
  const name = str(o._cm, 120) ?? str(o.caller_name, 120);
  const label = ({ exotel: 'Exotel', myoperator: 'MyOperator', knowlarity: 'Knowlarity', servetel: 'Servetel' } as Record<string, string>)[provider] ?? 'Phone';
  return { leads: [{
    name: name ?? `Caller ${phone}`, phone,
    message: [`${status && /miss|no.?answer|busy|fail/i.test(status) ? 'Missed call' : 'Call'}${called ? ` on ${called}` : ''}`, status ? `(${status})` : null].filter(Boolean).join(' '),
    sourceRef: (() => { const r = firstOf(o, CALL_REF); return r ? `call:${r}` : null; })(), tags: ['Call', label]
  }] };
}

// ------------------------------------------------------------------ JustDial (their team installs the link)
/**
 * JustDial has no self-serve screen: the seller sends the link to their JustDial account manager, who sets it up; they
 * call it with GET query parameters (per CRM vendors' guides; JustDial publishes no field list). The usual names are read;
 * the source's mapping fixes anything else after the first lead.
 */
const JD_ALIASES: Record<string, string> = { leadid: 'lead_id', prefix: 'salutation', area: 'area', category: 'product', branchname: 'branch', branch_name: 'branch', mobile_no: 'mobile', phone_no: 'phone', email_id: 'email' };
export function justdial(raw: string, ct: string | null, query: Record<string, string> = {}, mapping: Record<string, string> = {}, customKeys: string[] = []): PresetResult {
  let o: Record<string, unknown> = { ...query };
  if (raw.trim()) o = { ...o, ...(isJson(raw, ct) ? (json(raw) as Record<string, unknown>) : form(raw)) };
  const renamed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) renamed[JD_ALIASES[k.toLowerCase()] ?? k] = v;
  const lead = mapFields(renamed, mapping, customKeys);
  lead.sourceRef = str(renamed.lead_id, 80) ? `jd:${str(renamed.lead_id, 80)}` : null;
  lead.tags = ['JustDial'];
  return { leads: lead.name || lead.phone || lead.email ? [lead] : [] };
}

// ------------------------------------------------------------------ Typeform
/**
 * Typeform POSTs `{event_type:'form_response', form_response:{token, definition:{fields:[{id,title,type}]}, answers:[{type,
 * field:{id,type}, text|email|phone_number|number|choice|choices|date|boolean|url}], hidden:{…}}}`. Each answer is named by
 * its question's title, so "Your name", "Phone number", "Email" map by themselves; the rest go to the mapping.
 */
export function typeform(raw: string, mapping: Record<string, string> = {}, customKeys: string[] = []): PresetResult {
  const j = json(raw) as { form_response?: Record<string, unknown> };
  const fr = j?.form_response;
  if (!fr || typeof fr !== 'object') throw new Error('bad_json');
  const titles = new Map<string, string>();
  const def = fr.definition as { fields?: { id?: string; title?: string }[] } | undefined;
  for (const f of def?.fields ?? []) if (f?.id) titles.set(f.id, String(f.title ?? f.id).replace(/[*?:]/g, '').trim().slice(0, 60));
  const flat: Record<string, unknown> = {};
  for (const a of (Array.isArray(fr.answers) ? fr.answers : []).slice(0, 60) as Record<string, unknown>[]) {
    const fid = (a.field as { id?: string } | undefined)?.id ?? '';
    const t = String(a.type ?? '');
    const v = t === 'choice' ? (a.choice as { label?: string } | undefined)?.label : t === 'choices' ? (a.choices as { labels?: string[] } | undefined)?.labels : (a as Record<string, unknown>)[t];
    const key = t === 'email' ? 'email' : t === 'phone_number' ? 'phone' : titles.get(fid) ?? fid;
    if (v != null && key) flat[key] = v;
  }
  for (const [k, v] of Object.entries((fr.hidden as Record<string, unknown>) ?? {})) flat[k] = v;
  const lead = mapFields(flat, mapping, customKeys);
  lead.sourceRef = str(fr.token, 80) ? `tf:${str(fr.token, 80)}` : null;
  lead.tags = ['Typeform'];
  return { leads: lead.name || lead.phone || lead.email ? [lead] : [] };
}

// ------------------------------------------------------------------ lead emails (Email app → Leads)
/**
 * Lead emails from portals (IndiaMART, JustDial, TradeIndia, 99acres, MagicBricks, Housing.com, NoBroker, Square Yards,
 * Sulekha) and any mail laid out as "Label: value" lines. No portal publishes its mail layout, so the reader is
 * deliberately generic: labelled lines first, then a phone number / email address found in the text. A mail with
 * neither a phone nor an email goes to "To check" instead of becoming a half lead. The mail's words are only data.
 */
export const MAIL_PROVIDERS: { key: string; name: string; domains: string[] }[] = [
  { key: 'indiamart', name: 'IndiaMART', domains: ['indiamart.com'] },
  { key: 'justdial', name: 'JustDial', domains: ['justdial.com'] },
  { key: 'tradeindia', name: 'TradeIndia', domains: ['tradeindia.com'] },
  { key: '99acres', name: '99acres', domains: ['99acres.com'] },
  { key: 'magicbricks', name: 'MagicBricks', domains: ['magicbricks.com'] },
  { key: 'housing', name: 'Housing.com', domains: ['housing.com'] },
  { key: 'nobroker', name: 'NoBroker', domains: ['nobroker.in', 'nobroker.com'] },
  { key: 'squareyards', name: 'Square Yards', domains: ['squareyards.com'] },
  { key: 'sulekha', name: 'Sulekha', domains: ['sulekha.com'] },
  { key: 'exportersindia', name: 'ExportersIndia', domains: ['exportersindia.com'] }
];
export const providerOfMail = (from: string): (typeof MAIL_PROVIDERS)[number] | null => {
  const d = from.toLowerCase().split('@')[1] ?? '';
  return MAIL_PROVIDERS.find((p) => p.domains.some((x) => d === x || d.endsWith(`.${x}`))) ?? null;
};
export interface MailRule { provider?: string | null; from?: string | null; subject?: string | null }
/** Does this mail fall under one of the business's rules? (a portal by its sending domain, or words in sender / subject) */
export function mailMatches(rules: MailRule[], m: { from: string; subject: string }): MailRule | null {
  const from = m.from.toLowerCase(), subj = m.subject.toLowerCase();
  for (const r of rules) {
    if (r.provider && r.provider !== 'any') { const p = providerOfMail(from); if (!p || p.key !== r.provider) continue; }
    if (r.from && !from.includes(r.from.toLowerCase())) continue;
    if (r.subject && !subj.includes(r.subject.toLowerCase())) continue;
    if (!r.provider && !r.from && !r.subject) continue;   // an empty rule would catch every mail
    return r;
  }
  return null;
}
const LABELS: Record<string, string> = {
  name: 'name', buyer_name: 'name', buyer: 'name', customer_name: 'name', contact_person: 'name', contact_name: 'name', sender_name: 'name', name_of_buyer: 'name', full_name: 'name', client_name: 'name', user_name: 'name',
  mobile: 'phone', mobile_no: 'phone', mobile_number: 'phone', phone: 'phone', phone_no: 'phone', phone_number: 'phone', contact_no: 'phone', contact_number: 'phone', contact: 'phone', call: 'phone', whatsapp: 'phone',
  email: 'email', email_id: 'email', e_mail: 'email', email_address: 'email', mail: 'email',
  company: 'company', company_name: 'company', firm: 'company', organisation: 'company', organization: 'company', business: 'company',
  city: 'city', location: 'city', locality: 'city', area: 'city', place: 'city', address: 'city',
  requirement: 'message', requirements: 'message', message: 'message', enquiry: 'message', inquiry: 'message', query: 'message', details: 'message', description: 'message', comments: 'message', remarks: 'message', looking_for: 'message', i_am_looking_for: 'message',
  product: 'product', product_name: 'product', product_service: 'product', service: 'product', category: 'product', project: 'product', project_name: 'product', property: 'product', enquiry_for: 'product', interested_in: 'product',
  budget: 'value', price_range: 'value'
};
const lkey = (k: string) => k.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const PHONE_IN_TEXT = /(?:\+?91[\s-]?|0)?[6-9]\d{4}[\s-]?\d{5}\b/g;
const EMAIL_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
export function leadFromMail(m: { from: string; fromName?: string | null; subject: string; text: string; messageId?: string | null }): { lead: IncomingLead | null; provider: string | null; reason?: string } {
  const p = providerOfMail(m.from);
  const own = new Set([m.from.toLowerCase()]);
  const flat: Record<string, string> = {};
  for (const line of m.text.replace(/\r/g, '').split('\n').slice(0, 400)) {
    const mm = /^\s*[*•\-]?\s*([A-Za-z][A-Za-z0-9 ./()&'-]{1,40}?)\s*[:：|–-]\s+(.{1,600})$/.exec(line);
    if (!mm) continue;
    const target = LABELS[lkey(mm[1]!)];
    if (target && !flat[target]) flat[target] = mm[2]!.trim();
  }
  const lead = mapFields(flat);
  if (!lead.phone) {
    const found = (m.text.match(PHONE_IN_TEXT) ?? []).map((x) => normPhone(x)).find(Boolean);
    if (found) lead.phone = found;
  }
  if (!lead.email) {
    const found = (m.text.match(EMAIL_IN_TEXT) ?? []).map((x) => normEmail(x)).find((e) => e && !own.has(e) && !(p?.domains.some((d) => e.endsWith(`@${d}`) || e.endsWith(`.${d}`))) && !/no-?reply|donotreply|notification|alerts?@/.test(e));
    if (found) lead.email = found;
  }
  if (!lead.phone && !lead.email) return { lead: null, provider: p?.key ?? null, reason: 'No phone number or email found in the mail' };
  if (!lead.message) lead.message = m.subject.slice(0, 300) || null;
  if (!lead.name) lead.name = lead.phone ?? lead.email;
  lead.sourceRef = m.messageId ? `mail:${m.messageId.slice(0, 180)}` : null;
  lead.tags = [p?.name ?? 'Email'];
  return { lead, provider: p?.key ?? null };
}

// ------------------------------------------------------------------ sample requests (the "Test" button)
/** What each connector's provider sends, to try a source's mapping without the provider (nothing is saved). */
export const SAMPLES: Record<string, { contentType: string; body: string; query?: Record<string, string> }> = {
  webhook: { contentType: 'application/json', body: JSON.stringify({ name: 'Ravi Kumar', phone: '9876543210', email: 'ravi@example.com', product: 'Wall paint', city: 'Jaipur', message: 'Need a quote for 50 litres' }) },
  google_ads: { contentType: 'application/json', body: JSON.stringify({ lead_id: 'TeSter-123', api_version: '1.0', form_id: 40000000, campaign_id: 20000000, google_key: '(your key)', is_test: true, gcl_id: 'TeSter',
    user_column_data: [{ column_id: 'FULL_NAME', string_value: 'Ravi Kumar' }, { column_id: 'PHONE_NUMBER', string_value: '+919876543210' }, { column_id: 'EMAIL', string_value: 'ravi@example.com' }, { column_id: 'COMPANY_NAME', string_value: 'Kumar Traders' }, { column_name: 'Which product?', string_value: 'Wall paint' }] }) },
  indiamart_push: { contentType: 'application/json', body: JSON.stringify({ CODE: 200, STATUS: 'SUCCESS', RESPONSE: { UNIQUE_QUERY_ID: '2900000001', QUERY_TYPE: 'W', QUERY_TIME: '2026-12-16 10:15:00', SENDER_NAME: 'Ravi Kumar', SENDER_MOBILE: '+91-9876543210', SENDER_EMAIL: 'ravi@example.com', SENDER_COMPANY: 'Kumar Traders', SENDER_CITY: 'Jaipur', QUERY_PRODUCT_NAME: 'Wall paint', QUERY_MESSAGE: 'Need 50 litres' } }) },
  call: { contentType: 'application/x-www-form-urlencoded', body: '', query: { CallSid: 'test-call-1', CallFrom: '09876543210', CallTo: '08047000000', DialCallStatus: 'no-answer' } },
  justdial: { contentType: 'application/x-www-form-urlencoded', body: '', query: { leadid: 'JD-TEST-1', name: 'Ravi Kumar', mobile: '9876543210', email: 'ravi@example.com', category: 'Paint Dealers', city: 'Jaipur', area: 'Malviya Nagar' } },
  typeform: { contentType: 'application/json', body: JSON.stringify({ event_type: 'form_response', form_response: { token: 'tf-test-1', definition: { fields: [{ id: 'a1', title: 'Your name', type: 'short_text' }, { id: 'a2', title: 'Which product?', type: 'multiple_choice' }] },
    answers: [{ type: 'text', text: 'Ravi Kumar', field: { id: 'a1', type: 'short_text' } }, { type: 'phone_number', phone_number: '+919876543210', field: { id: 'a3', type: 'phone_number' } }, { type: 'email', email: 'ravi@example.com', field: { id: 'a4', type: 'email' } }, { type: 'choice', choice: { label: 'Wall paint' }, field: { id: 'a2', type: 'multiple_choice' } }] } }) }
};
