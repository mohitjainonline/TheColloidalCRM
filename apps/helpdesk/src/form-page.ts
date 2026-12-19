import type { Row } from '@crm/app-sdk';

/**
 * The business's public support form (hosted by core at /api/public/helpdesk/<business>/form/<form>): plain HTML, no
 * script, every text escaped. A hidden "website" field catches bots (core and the app also limit entries per minute).
 */
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : typeof v === 'string' && v ? (JSON.parse(v) as T[]) : []);
const BUILTIN: Record<string, { label: string; type: string; required?: boolean }> = {
  name: { label: 'Your name / shop', type: 'text', required: true }, phone: { label: 'Phone / WhatsApp', type: 'tel', required: true }, email: { label: 'Email', type: 'email' },
  order_no: { label: 'Order or invoice number (if any)', type: 'text' }, message: { label: 'What is the problem?', type: 'textarea', required: true }
};
const CSS = `*{box-sizing:border-box}body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f7f9;margin:0;padding:16px;color:#111}
.card{max-width:520px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:20px}h1{font-size:1.3rem;margin:0 0 6px}p.intro{color:#555;margin:0 0 14px}
label{display:block;font-weight:600;margin:12px 0 4px;font-size:.95rem}input,select,textarea{width:100%;padding:10px;border:1px solid #d1d5db;border-radius:9px;font:inherit}
textarea{min-height:110px}.opt label{font-weight:400;display:flex;gap:8px;align-items:center}.opt input{width:auto}button{margin-top:16px;width:100%;padding:12px;border:0;border-radius:10px;background:#111;color:#fff;font-size:1rem}
.hp{position:absolute;left:-5000px}.muted{color:#777;font-size:.8rem;margin-top:12px}.req{color:#b91c1c}`;
const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style></head><body>${body}</body></html>`;

export function formPage(f: Row, fields: Row[], cats: Row[], action: string, business: string): string {
  const parts: string[] = [];
  for (const k of arr<string>(f.field_keys)) {
    if (k === 'category') {
      if (f.category) continue;                         // the form is for one category
      parts.push(`<label for="f_category">What is it about?</label><select id="f_category" name="category"><option value="">Choose…</option>${cats.map((c) => `<option value="${esc(c.key)}">${esc(c.label)}</option>`).join('')}</select>`);
      continue;
    }
    const b = BUILTIN[k];
    if (b) {
      const req = b.required ? ' required' : '';
      parts.push(`<label for="f_${esc(k)}">${esc(b.label)}${b.required ? ' <span class="req">*</span>' : ''}</label>` +
        (b.type === 'textarea' ? `<textarea id="f_${esc(k)}" name="${esc(k)}" maxlength="3000"${req}></textarea>` : `<input id="f_${esc(k)}" name="${esc(k)}" type="${b.type}" maxlength="200"${req}${k === 'phone' ? ' inputmode="tel"' : ''}>`));
      continue;
    }
    const x = fields.find((y) => y.key === k);
    if (!x) continue;
    const id = `f_${esc(k)}`, req = x.required ? ' required' : '', star = x.required ? ' <span class="req">*</span>' : '';
    switch (x.type) {
      case 'dropdown': parts.push(`<label for="${id}">${esc(x.label)}${star}</label><select id="${id}" name="${esc(k)}"${req}><option value="">Choose…</option>${arr<string>(x.options).map((o) => `<option>${esc(o)}</option>`).join('')}</select>`); break;
      case 'checkbox': parts.push(`<div class="opt"><label><input type="checkbox" name="${esc(k)}" value="yes"${req}> ${esc(x.label)}${star}</label></div>`); break;
      case 'number': parts.push(`<label for="${id}">${esc(x.label)}${star}</label><input id="${id}" name="${esc(k)}" type="number" step="any"${req}>`); break;
      case 'date': parts.push(`<label for="${id}">${esc(x.label)}${star}</label><input id="${id}" name="${esc(k)}" type="date"${req}>`); break;
      default: parts.push(`<label for="${id}">${esc(x.label)}${star}</label><input id="${id}" name="${esc(k)}" type="text" maxlength="500"${req}>`);
    }
  }
  const title = (f.title as string) || (business ? `${business} — support` : 'Support');
  return page(title, `<form class="card" method="post" action="${esc(action)}"><h1>${esc(title)}</h1>${f.intro ? `<p class="intro">${esc(f.intro)}</p>` : ''}
${parts.join('\n')}
<div class="hp" aria-hidden="true"><label>Website<input name="website" tabindex="-1" autocomplete="off"></label></div>
<button type="submit">Send</button><p class="muted">${business ? `Sent to ${esc(business)}. ` : ''}Your details are used only to help you with this request.</p></form>`);
}
export function thanksPage(f: Row, business: string, number: string | null): string {
  return page('Thank you', `<div class="card"><h1>Thank you!</h1><p class="intro">${esc((f.thank_you as string) || `We have your request${number ? ` (${number})` : ''}${business ? ` — ${business} will get back to you soon` : ' and will get back to you soon'}.`)}</p></div>`);
}
