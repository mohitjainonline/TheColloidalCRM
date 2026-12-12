/**
 * WhatsApp message templates (P40, 2026-12-12): the subscriber's own templates in their own WhatsApp Business Account,
 * made, checked, sent for approval and sent to customers from One. Meta's Template API (read 2026-12-12):
 *   GET    /{waba_id}/message_templates?fields=…&limit=&after=   list (paging.cursors.after / paging.next)
 *   POST   /{waba_id}/message_templates  {name, language, category, components}  -> {id, status, category}
 *   POST   /{template_id}  {components, category?}   edit (only APPROVED / REJECTED / PAUSED; re-reviewed by Meta)
 *   DELETE /{waba_id}/message_templates?name=…&hsm_id=…   one language of a template
 *   POST   /{phone_number_id}/messages  {type: template, template: {name, language: {code}, components: [parameters]}}
 * Statuses: APPROVED, PENDING, REJECTED (rejected_reason), PAUSED, DISABLED, IN_APPEAL, ARCHIVED, LIMIT_EXCEEDED, …
 * Webhook fields (entry.id = WABA id): message_template_status_update, message_template_quality_update, template_category_update.
 * Rules checked before Meta sees a template (Meta's component limits): name a-z 0-9 _ (≤ 512); header text ≤ 60 with at most
 * one variable; body ≤ 1024; footer ≤ 60 without variables; up to 10 buttons (quick replies grouped first), URL ≤ 2 (one
 * variable, at the end), phone ≤ 1; variables {{1}}…{{n}} numbered in order, with text between them, not first or last, each
 * with an example. Image headers need Meta's upload API with a person's (not a system user's) token: not built yet.
 */
export type Category = 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
export type Button = { type: 'QUICK_REPLY'; text: string } | { type: 'URL'; text: string; url: string; example?: string } | { type: 'PHONE_NUMBER'; text: string; phone: string };
export interface Draft {
  name: string; language: string; category: Category;
  header?: { text: string; example?: string } | null;
  body: { text: string; examples: string[] };
  footer?: string | null;
  buttons?: Button[];
  /** AUTHENTICATION (one-time codes): Meta writes the text itself */
  auth?: { securityNote: boolean; expiryMinutes?: number | null } | null;
}
export interface Problem { field: string; message: string }

export const LANGUAGES: [string, string][] = [['en', 'English'], ['en_US', 'English (US)'], ['en_GB', 'English (UK)'], ['hi', 'Hindi'], ['mr', 'Marathi'], ['gu', 'Gujarati'],
  ['bn', 'Bengali'], ['ta', 'Tamil'], ['te', 'Telugu'], ['kn', 'Kannada'], ['ml', 'Malayalam'], ['pa', 'Punjabi'], ['ur', 'Urdu']];
const VAR = /\{\{\s*(\d+)\s*\}\}/g;
const varsIn = (t: string) => [...t.matchAll(VAR)].map((m) => Number(m[1]));
const words = (t: string) => t.replace(VAR, ' ').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/** Meta's rules, in plain words, field by field. Empty = Meta should accept the shape (the content is still reviewed). */
export function checkTemplate(d: Draft): Problem[] {
  const p: Problem[] = [];
  const add = (field: string, message: string) => p.push({ field, message });
  if (!/^[a-z0-9_]{1,512}$/.test(d.name ?? '')) add('name', 'Name: only small letters (a-z), numbers and _ (no spaces), e.g. order_update.');
  if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(d.language ?? '')) add('language', 'Choose a language.');
  if (!['UTILITY', 'MARKETING', 'AUTHENTICATION'].includes(d.category)) add('category', 'Choose a category.');
  if (d.category === 'AUTHENTICATION') {
    const m = d.auth?.expiryMinutes;
    if (m != null && (!Number.isInteger(m) || m < 1 || m > 90)) add('auth', 'Code expiry: 1 to 90 minutes.');
    return p;   // Meta writes the text of one-time-code templates itself
  }
  // header
  if (d.header && d.header.text?.trim()) {
    const h = d.header.text;
    if (h.length > 60) add('header', `Header: at most 60 characters (now ${h.length}).`);
    const hv = varsIn(h);
    if (hv.length > 1 || (hv.length === 1 && hv[0] !== 1)) add('header', 'Header: at most one variable, written {{1}}.');
    if (hv.length === 1 && !d.header.example?.trim()) add('header', 'Header: give an example for {{1}} (Meta needs one to review).');
    if (/[*_~`]/.test(h.replace(VAR, ''))) add('header', 'Header: no formatting characters (* _ ~ `).');
    if (/\n/.test(h)) add('header', 'Header: one line only.');
  }
  // body
  const t = d.body?.text ?? '';
  if (!t.trim()) add('body', 'Write the message text.');
  if (t.length > 1024) add('body', `Message: at most 1024 characters (now ${t.length}).`);
  const v = varsIn(t);
  const distinct = [...new Set(v)];
  if (v.some((n, i) => n !== i + 1)) add('body', 'Variables must be numbered in order: {{1}}, then {{2}}, then {{3}} … each once.');
  if (v.length) {
    if (/^\s*\{\{\s*\d+\s*\}\}/.test(t)) add('body', 'The message cannot start with a variable: begin with a word (e.g. "Hello {{1}}").');
    if (/\{\{\s*\d+\s*\}\}[\s.!?।,]*$/.test(t)) add('body', 'The message cannot end with a variable: add a few words after the last one.');
    if (/\}\}[\s]*\{\{/.test(t)) add('body', 'Put some text between two variables.');
    if (words(t) < 2 * distinct.length + 1) add('body', 'Too many variables for this length: add more words (Meta rejects messages that are mostly variables).');
    const ex = d.body.examples ?? [];
    distinct.forEach((n) => { if (!ex[n - 1]?.trim()) add(`example.${n}`, `Give an example for {{${n}}} (Meta needs one to review).`); });
    ex.forEach((e, i) => { if (e && /[\n\t]| {4,}/.test(e)) add(`example.${i + 1}`, `Example {{${i + 1}}}: one line, no tabs or long spaces.`); });
  }
  // footer
  if (d.footer) {
    if (d.footer.length > 60) add('footer', `Footer: at most 60 characters (now ${d.footer.length}).`);
    if (varsIn(d.footer).length) add('footer', 'Footer: no variables.');
  }
  // buttons
  const b = d.buttons ?? [];
  if (b.length > 10) add('buttons', 'At most 10 buttons.');
  if (b.filter((x) => x.type === 'URL').length > 2) add('buttons', 'At most 2 website buttons.');
  if (b.filter((x) => x.type === 'PHONE_NUMBER').length > 1) add('buttons', 'At most 1 call button.');
  b.forEach((x, i) => {
    const f = `button.${i + 1}`;
    if (!x.text?.trim() || x.text.length > 25) add(f, `Button ${i + 1}: text of 1 to 25 characters.`);
    if (x.type === 'URL') {
      let ok = false; try { const u = new URL(x.url.replace(VAR, 'x')); ok = u.protocol === 'https:' || u.protocol === 'http:'; } catch { ok = false; }
      if (!ok || x.url.length > 2000) add(f, `Button ${i + 1}: a full web address (https://…), at most 2000 characters.`);
      const uv = varsIn(x.url);
      if (uv.length > 1 || (uv.length === 1 && (uv[0] !== 1 || !/\{\{\s*1\s*\}\}$/.test(x.url)))) add(f, `Button ${i + 1}: at most one variable, {{1}}, at the very end of the address.`);
      if (uv.length === 1 && !x.example?.trim()) add(f, `Button ${i + 1}: give an example for the end of the address.`);
    }
    if (x.type === 'PHONE_NUMBER' && !/^\+?\d{6,20}$/.test(x.phone ?? '')) add(f, `Button ${i + 1}: a phone number with country code, e.g. +919810012345.`);
  });
  return p;
}

/** Quick replies first, then the others (Meta refuses a quick reply between two other buttons). */
const ordered = (b: Button[]) => [...b.filter((x) => x.type === 'QUICK_REPLY'), ...b.filter((x) => x.type !== 'QUICK_REPLY')];

/** The draft as Meta's `components`. */
export function toComponents(d: Draft): Record<string, unknown>[] {
  if (d.category === 'AUTHENTICATION') return [
    { type: 'BODY', ...(d.auth?.securityNote ? { add_security_recommendation: true } : {}) },
    ...(d.auth?.expiryMinutes ? [{ type: 'FOOTER', code_expiration_minutes: d.auth.expiryMinutes }] : []),
    { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE' }] }
  ];
  const out: Record<string, unknown>[] = [];
  if (d.header?.text?.trim()) out.push({ type: 'HEADER', format: 'TEXT', text: d.header.text, ...(varsIn(d.header.text).length ? { example: { header_text: [d.header.example] } } : {}) });
  const n = new Set(varsIn(d.body.text)).size;
  out.push({ type: 'BODY', text: d.body.text, ...(n ? { example: { body_text: [d.body.examples.slice(0, n)] } } : {}) });
  if (d.footer?.trim()) out.push({ type: 'FOOTER', text: d.footer });
  const b = ordered(d.buttons ?? []);
  if (b.length) out.push({ type: 'BUTTONS', buttons: b.map((x) => x.type === 'QUICK_REPLY' ? { type: 'QUICK_REPLY', text: x.text }
    : x.type === 'URL' ? { type: 'URL', text: x.text, url: x.url, ...(varsIn(x.url).length ? { example: [x.example] } : {}) }
    : { type: 'PHONE_NUMBER', text: x.text, phone_number: x.phone }) });
  return out;
}

/** Meta's `components` back as a draft (for editing, preview and sending). */
export function fromComponents(meta: { name: string; language: string; category: string; components?: unknown }): Draft {
  const comps = (Array.isArray(meta.components) ? meta.components : []) as Record<string, any>[];
  const by = (t: string) => comps.find((c) => String(c.type).toUpperCase() === t);
  const h = by('HEADER'), body = by('BODY'), f = by('FOOTER'), bs = by('BUTTONS');
  const category = (['UTILITY', 'MARKETING', 'AUTHENTICATION'].includes(String(meta.category)) ? meta.category : 'UTILITY') as Category;
  return {
    name: meta.name, language: meta.language, category,
    header: h && String(h.format ?? 'TEXT').toUpperCase() === 'TEXT' && typeof h.text === 'string' ? { text: h.text, example: h.example?.header_text?.[0] } : null,
    body: { text: typeof body?.text === 'string' ? body.text : '', examples: (body?.example?.body_text?.[0] ?? []).map(String) },
    footer: typeof f?.text === 'string' ? f.text : null,
    buttons: (Array.isArray(bs?.buttons) ? bs.buttons : []).flatMap((x: any): Button[] => {
      const t = String(x.type).toUpperCase();
      if (t === 'QUICK_REPLY') return [{ type: 'QUICK_REPLY', text: String(x.text ?? '') }];
      if (t === 'URL') return [{ type: 'URL', text: String(x.text ?? ''), url: String(x.url ?? ''), example: x.example?.[0] }];
      if (t === 'PHONE_NUMBER') return [{ type: 'PHONE_NUMBER', text: String(x.text ?? ''), phone: String(x.phone_number ?? '') }];
      return [];
    }),
    ...(category === 'AUTHENTICATION' ? { auth: { securityNote: !!body?.add_security_recommendation, expiryMinutes: f?.code_expiration_minutes ?? null } } : {})
  };
}

/** What a template needs filled when it is sent: header {{1}}, body {{1}}…{{n}}, the end of each website address. */
export function slots(d: Draft): { key: string; label: string }[] {
  const s: { key: string; label: string }[] = [];
  if (d.header?.text && varsIn(d.header.text).length) s.push({ key: 'header.1', label: 'Header {{1}}' });
  [...new Set(varsIn(d.body.text))].forEach((n) => s.push({ key: `body.${n}`, label: `{{${n}}}` }));
  ordered(d.buttons ?? []).forEach((b, i) => { if (b.type === 'URL' && varsIn(b.url).length) s.push({ key: `button.${i}`, label: `Button "${b.text}" link end` }); });
  return s;
}
/** Values may not hold new lines, tabs or long runs of spaces (Meta refuses them). */
export const cleanValue = (v: string) => v.replace(/[\n\r\t]+/g, ' ').replace(/ {4,}/g, '   ').trim().slice(0, 1000);
const fill = (t: string, vals: (n: number) => string) => t.replace(VAR, (_m, n) => vals(Number(n)));

/** The message as the customer will read it (preview and the copy kept in the chat). */
export function render(d: Draft, values: Record<string, string>): string {
  if (d.category === 'AUTHENTICATION') return '(one-time code)';
  const parts = [d.header?.text ? fill(d.header.text, () => values['header.1'] ?? '{{1}}') : null, fill(d.body.text, (n) => values[`body.${n}`] ?? `{{${n}}}`), d.footer || null].filter(Boolean);
  const btns = ordered(d.buttons ?? []).map((b, i) => (b.type === 'URL' ? `[${b.text}: ${fill(b.url, () => values[`button.${i}`] ?? '{{1}}')}]` : `[${b.text}]`));
  return [...parts, ...(btns.length ? [btns.join(' ')] : [])].join('\n');
}
/** The `components` of a template message (parameters in Meta's order). */
export function sendComponents(d: Draft, values: Record<string, string>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (d.header?.text && varsIn(d.header.text).length) out.push({ type: 'header', parameters: [{ type: 'text', text: cleanValue(values['header.1'] ?? '') }] });
  const n = [...new Set(varsIn(d.body.text))];
  if (n.length) out.push({ type: 'body', parameters: n.map((k) => ({ type: 'text', text: cleanValue(values[`body.${k}`] ?? '') })) });
  ordered(d.buttons ?? []).forEach((b, i) => {
    if (b.type === 'URL' && varsIn(b.url).length) out.push({ type: 'button', sub_type: 'url', index: String(i), parameters: [{ type: 'text', text: cleanValue(values[`button.${i}`] ?? '') }] });
  });
  return out;
}

/** Why Meta rejected a template, and what to change (rejected_reason). */
export const REJECTION: Record<string, string> = {
  INVALID_FORMAT: 'The format is not right (variables, spelling, or a link Meta could not open). Check the variables and examples, then submit again.',
  INCORRECT_CATEGORY: 'The category does not match the text. A message that sells or offers something is MARKETING; an update about an order, bill or payment is UTILITY.',
  PROMOTIONAL: 'The text reads as promotion for a UTILITY template. Remove offers / sales words, or choose MARKETING.',
  TAG_CONTENT_MISMATCH: 'The text does not match the category or language chosen. Check both.',
  ABUSIVE_CONTENT: 'Meta found content against its rules. Rewrite the message politely and plainly.',
  SCAM: 'Meta thought the message could mislead people. Say clearly who you are and why you write.',
  CATEGORY_NOT_AVAILABLE: 'This category is not available for your account.',
  NONE: 'Meta did not give a reason. Check the text against WhatsApp\'s rules and submit again.'
};
export const STATUS_TEXT: Record<string, string> = {
  APPROVED: 'Approved: ready to send', PENDING: 'Waiting for Meta\'s review (minutes to a day)', REJECTED: 'Rejected by Meta', PAUSED: 'Paused by Meta (customers reported it or did not read it)',
  DISABLED: 'Disabled by Meta', IN_APPEAL: 'Appeal in review', ARCHIVED: 'Archived (unused for a long time)', LIMIT_EXCEEDED: 'Template limit reached', PENDING_DELETION: 'Being deleted', DELETED: 'Deleted',
  FLAGGED: 'Flagged: quality is low; may be paused', LOCKED: 'Locked by Meta', REINSTATED: 'Approved again', UNARCHIVED: 'Back from the archive'
};

// ---------------------------------------------------------------- what One can fill in by itself when sending
export const FIELDS: [string, string][] = [
  ['customer.name', 'Customer name'], ['business.name', 'Your business name'],
  ['order.no', 'Order number'], ['order.total', 'Order total'], ['order.status', 'Order status'],
  ['invoice.no', 'Invoice number'], ['invoice.total', 'Invoice total'], ['invoice.due', 'Amount due'], ['invoice.paid', 'Amount paid'], ['invoice.due_date', 'Due date'],
  ['pay.link', 'UPI payment link (Online payments app)'],
  ['product.name', 'Product name'], ['product.price', 'Product price (with GST)']
];

// ---------------------------------------------------------------- starter library: English + Hindi (owner, 2026-12-12)
export interface Starter { key: string; label: string; category: Category; drafts: { language: string; body: string; fields: string[]; footer?: string; buttons?: Button[] }[] }
export const STARTERS: Starter[] = [
  { key: 'order_confirmed', label: 'Order confirmed', category: 'UTILITY', drafts: [
    { language: 'en', body: 'Hello {{1}}, thank you for your order {{2}} with {{3}}. Order total: ₹{{4}}. We will message you again when it is dispatched.', fields: ['customer.name', 'order.no', 'business.name', 'order.total'] },
    { language: 'hi', body: 'नमस्ते {{1}}, आपके ऑर्डर {{2}} के लिए धन्यवाद। कुल राशि ₹{{3}} है। ऑर्डर भेजते ही हम आपको फिर संदेश भेजेंगे। – {{4}} टीम', fields: ['customer.name', 'order.no', 'order.total', 'business.name'] }] },
  { key: 'order_dispatched', label: 'Order dispatched', category: 'UTILITY', drafts: [
    { language: 'en', body: 'Hello {{1}}, your order {{2}} has been dispatched and is on its way. Thank you for buying from {{3}}, we hope to serve you again.', fields: ['customer.name', 'order.no', 'business.name'] },
    { language: 'hi', body: 'नमस्ते {{1}}, आपका ऑर्डर {{2}} भेज दिया गया है और रास्ते में है। {{3}} से खरीदारी के लिए धन्यवाद।', fields: ['customer.name', 'order.no', 'business.name'] }] },
  { key: 'invoice_payment_link', label: 'Invoice with payment link', category: 'UTILITY', drafts: [
    { language: 'en', body: 'Hello {{1}}, invoice {{2}} from {{3}} for ₹{{4}} is ready. You can pay by UPI here: {{5}} Thank you for your business.', fields: ['customer.name', 'invoice.no', 'business.name', 'invoice.due', 'pay.link'] },
    { language: 'hi', body: 'नमस्ते {{1}}, ₹{{2}} का बिल {{3}} तैयार है। आप यहाँ UPI से भुगतान कर सकते हैं: {{4}} धन्यवाद, {{5}} टीम', fields: ['customer.name', 'invoice.due', 'invoice.no', 'pay.link', 'business.name'] }] },
  { key: 'payment_reminder', label: 'Payment reminder', category: 'UTILITY', drafts: [
    { language: 'en', body: 'Hello {{1}}, a reminder from {{2}} that ₹{{3}} is due on invoice {{4}}. You can pay by UPI here: {{5}} Please ignore this message if you have already paid.', fields: ['customer.name', 'business.name', 'invoice.due', 'invoice.no', 'pay.link'] },
    { language: 'hi', body: 'नमस्ते {{1}}, याद दिला दें कि बिल {{2}} पर ₹{{3}} बाकी है। UPI से भुगतान यहाँ करें: {{4}} अगर आप भुगतान कर चुके हैं तो इस संदेश को अनदेखा करें। – {{5}} टीम', fields: ['customer.name', 'invoice.no', 'invoice.due', 'pay.link', 'business.name'] }] },
  { key: 'payment_received', label: 'Payment received (thank you)', category: 'UTILITY', drafts: [
    { language: 'en', body: 'Hello {{1}}, thank you for your payment of ₹{{2}} for invoice {{3}}. It has been received by {{4}} and your account is updated.', fields: ['customer.name', 'invoice.paid', 'invoice.no', 'business.name'] },
    { language: 'hi', body: 'नमस्ते {{1}}, बिल {{2}} के लिए आपका ₹{{3}} का भुगतान हमें मिल गया है। समय पर भुगतान के लिए धन्यवाद। – {{4}} टीम', fields: ['customer.name', 'invoice.no', 'invoice.paid', 'business.name'] }] },
  { key: 'back_in_stock', label: 'Back in stock', category: 'MARKETING', drafts: [
    { language: 'en', body: 'Hello {{1}}, good news! {{2}} is back in stock at {{3}}. Reply to this message to place your order.', fields: ['customer.name', 'product.name', 'business.name'], footer: 'Reply STOP to unsubscribe', buttons: [{ type: 'QUICK_REPLY', text: 'Order now' }] },
    { language: 'hi', body: 'नमस्ते {{1}}, खुशखबरी! {{2}} फिर से स्टॉक में है। ऑर्डर करने के लिए इस संदेश का जवाब दें। – {{3}} टीम', fields: ['customer.name', 'product.name', 'business.name'], footer: 'संदेश बंद करने के लिए STOP लिखें', buttons: [{ type: 'QUICK_REPLY', text: 'ऑर्डर करें' }] }] },
  { key: 'new_product', label: 'New product', category: 'MARKETING', drafts: [
    { language: 'en', body: 'Hello {{1}}, there is something new at {{2}}: {{3}} for ₹{{4}}. Reply to this message to know more or to order.', fields: ['customer.name', 'business.name', 'product.name', 'product.price'], footer: 'Reply STOP to unsubscribe', buttons: [{ type: 'QUICK_REPLY', text: 'Order now' }] },
    { language: 'hi', body: 'नमस्ते {{1}}, आपके लिए कुछ नया: {{2}}, कीमत ₹{{3}}। ज़्यादा जानने या ऑर्डर करने के लिए इस संदेश का जवाब दें। – {{4}} टीम', fields: ['customer.name', 'product.name', 'product.price', 'business.name'], footer: 'संदेश बंद करने के लिए STOP लिखें', buttons: [{ type: 'QUICK_REPLY', text: 'ऑर्डर करें' }] }] }
];
/** Examples Meta reviews (realistic, never a real customer). */
export function sampleFor(field: string, o: { business: string; payLink: string }): string {
  const s: Record<string, string> = { 'customer.name': 'Sharma Stores', 'business.name': o.business, 'order.no': 'ORD-00012', 'order.total': '1,250.00', 'order.status': 'confirmed',
    'invoice.no': 'INV-00007', 'invoice.total': '2,360.00', 'invoice.due': '2,360.00', 'invoice.paid': '2,360.00', 'invoice.due_date': '15 Jan 2027', 'pay.link': o.payLink,
    'product.name': 'Basmati Rice 5 kg', 'product.price': '450.00' };
  return s[field] ?? 'Sample';
}
export function starterDraft(st: Starter, dr: Starter['drafts'][number], o: { business: string; payLink: string }): Draft {
  return { name: st.key, language: dr.language, category: st.category, header: null, body: { text: dr.body, examples: dr.fields.map((f) => sampleFor(f, o)) }, footer: dr.footer ?? null, buttons: dr.buttons ?? [] };
}

// ---------------------------------------------------------------- Meta's Template API
export class TemplateApiError extends Error { constructor(public readonly code: string, message: string, public readonly status = 502) { super(message); } }
export interface MetaTemplate { id: string; name: string; language: string; category: string; status: string; components?: unknown; rejected_reason?: string; quality_score?: { score?: string }; last_updated_time?: string }
export interface TemplateApi {
  list(a: { accessToken: string; wabaId: string }): Promise<MetaTemplate[]>;
  create(a: { accessToken: string; wabaId: string; name: string; language: string; category: Category; components: Record<string, unknown>[] }): Promise<{ id: string; status: string; category: string }>;
  edit(a: { accessToken: string; templateId: string; category?: Category; components: Record<string, unknown>[] }): Promise<void>;
  remove(a: { accessToken: string; wabaId: string; name: string; templateId: string }): Promise<void>;
}
const FIELDS_Q = 'id,name,language,category,status,components,rejected_reason,quality_score,last_updated_time';

export class MetaTemplateApi implements TemplateApi {
  constructor(private readonly version = 'v21.0', private readonly fetchImpl: typeof fetch = fetch) {}
  private async req(path: string, token: string, init: { method?: string; body?: unknown } = {}): Promise<any> {
    let res: Response;
    try {
      res = await this.fetchImpl(path.startsWith('https://') ? path : `https://graph.facebook.com/${this.version}/${path}`, {
        method: init.method ?? 'GET', headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}), signal: AbortSignal.timeout(20_000), redirect: 'error'
      });
    } catch { throw new TemplateApiError('meta_unreachable', 'Meta did not respond. Try again in a minute.'); }
    const j = await res.json().catch(() => ({})) as any;
    if (!res.ok) throw metaError(res.status, j?.error);
    return j;
  }
  async list(a: { accessToken: string; wabaId: string }) {
    const out: MetaTemplate[] = [];
    let next: string | null = `${encodeURIComponent(a.wabaId)}/message_templates?fields=${FIELDS_Q}&limit=100`;
    for (let page = 0; next && page < 30; page++) {
      const j = await this.req(next, a.accessToken);
      out.push(...((j.data ?? []) as MetaTemplate[]));
      // only follow Meta's own next page
      next = typeof j.paging?.next === 'string' && j.paging.next.startsWith('https://graph.facebook.com/') ? j.paging.next : null;
    }
    return out;
  }
  async create(a: Parameters<TemplateApi['create']>[0]) {
    const j = await this.req(`${encodeURIComponent(a.wabaId)}/message_templates`, a.accessToken, { method: 'POST', body: { name: a.name, language: a.language, category: a.category, components: a.components } });
    return { id: String(j.id), status: String(j.status ?? 'PENDING'), category: String(j.category ?? a.category) };
  }
  async edit(a: Parameters<TemplateApi['edit']>[0]) {
    await this.req(encodeURIComponent(a.templateId), a.accessToken, { method: 'POST', body: { components: a.components, ...(a.category ? { category: a.category } : {}) } });
  }
  async remove(a: Parameters<TemplateApi['remove']>[0]) {
    await this.req(`${encodeURIComponent(a.wabaId)}/message_templates?name=${encodeURIComponent(a.name)}&hsm_id=${encodeURIComponent(a.templateId)}`, a.accessToken, { method: 'DELETE' });
  }
}
/** Meta's error as our code. Meta's message is shown only for template content problems (code 100, never a token). */
export function metaError(status: number, e: { code?: number; error_subcode?: number; error_user_title?: string; error_user_msg?: string } | undefined): TemplateApiError {
  const c = e?.code, sub = e?.error_subcode;
  if (c === 190) return new TemplateApiError('meta_token_invalid', 'Meta did not accept the access token. Connect your WhatsApp number again (App Store → WhatsApp Business → setup).');
  if (c === 200 || c === 10 || status === 403) return new TemplateApiError('meta_no_permission', 'The connection may not manage templates (whatsapp_business_management). Connect with Facebook again and allow it.');
  if (c === 80008 || c === 4 || status === 429) return new TemplateApiError('meta_rate_limited', 'Meta asks to slow down. Try again in a few minutes.');
  if (sub === 2388024 || sub === 2388023) return new TemplateApiError('template_exists', 'A template with this name and language already exists (or is being deleted). Use another name.', 409);
  if (sub === 2388019) return new TemplateApiError('template_limit', 'Your WhatsApp account has reached its template limit. Delete unused templates.', 409);
  if (c === 100) {
    const msg = [e?.error_user_title, e?.error_user_msg].filter(Boolean).join(': ').replace(/EAA[A-Za-z0-9]+/g, '…').slice(0, 300);
    return new TemplateApiError('meta_template_refused', msg ? `Meta did not accept the template: ${msg}` : 'Meta did not accept the template. Check the text and try again.', 422);
  }
  return new TemplateApiError('meta_error', `Meta refused the request (${status}).`);
}
