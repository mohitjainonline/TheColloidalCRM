import { createHash } from 'node:crypto';
import type { Row } from '@crm/app-sdk';
import { condOf, condText } from './conditions.js';

/**
 * The public web form (hosted by core at /api/public/leads/<business>/form/<form>): plain HTML, every text escaped. A
 * hidden "website" field catches bots (people never see it; core and the app also limit entries per minute).
 * Conditional fields: one small fixed script (allowed by core's CSP through its sha256 hash, nothing else may run)
 * shows a field only when its condition matches. Without the script every field shows with an "(only if …)" hint and
 * the server checks the same conditions, so the form works either way.
 */
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : typeof v === 'string' && v ? (JSON.parse(v) as T[]) : []);
const BUILTIN: Record<string, { label: string; type: string; required?: boolean }> = {
  name: { label: 'Your name', type: 'text', required: true }, phone: { label: 'Phone / WhatsApp', type: 'tel' }, email: { label: 'Email', type: 'email' },
  company: { label: 'Company / shop', type: 'text' }, city: { label: 'City', type: 'text' }, message: { label: 'What do you need?', type: 'textarea' }
};
const CSS = `*{box-sizing:border-box}body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f7f9;margin:0;padding:16px;color:#111}
.card{max-width:520px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:20px}h1{font-size:1.3rem;margin:0 0 6px}p.intro{color:#555;margin:0 0 14px}
label{display:block;font-weight:600;margin:12px 0 4px;font-size:.95rem}input,select,textarea{width:100%;padding:10px;border:1px solid #d1d5db;border-radius:9px;font:inherit}
textarea{min-height:90px}.opt label{font-weight:400;display:flex;gap:8px;align-items:center}.opt input{width:auto}button{margin-top:16px;width:100%;padding:12px;border:0;border-radius:10px;background:#111;color:#fff;font-size:1rem}
.hp{position:absolute;left:-5000px}.hint{color:#777;font-weight:400;font-size:.8rem}.js .hint{display:none}[hidden]{display:none!important}.muted{color:#777;font-size:.8rem;margin-top:12px}.req{color:#b91c1c}`;

const page = (title: string, body: string, script = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style></head><body>${body}${script ? `<script>${script}</script>` : ''}</body></html>`;

/** The only script on the page: the same text for every form (so its hash never changes), reads data-* attributes. */
export const FORM_SCRIPT = `(function(){var f=document.getElementById('lf');if(!f)return;f.className+=' js';var w=[].slice.call(f.querySelectorAll('[data-if]'));
function val(n){var o=[];[].forEach.call(f.elements,function(e){if(e.name!==n||e.disabled)return;if((e.type==='checkbox'||e.type==='radio')&&!e.checked)return;var v=String(e.value||'').trim().toLowerCase();if(v)o.push(v==='on'||v==='true'?'yes':v)});return o}
function ok(d){var g=val(d.getAttribute('data-if')),op=d.getAttribute('data-op'),v=JSON.parse(d.getAttribute('data-v')||'null');if(op==='not_empty')return g.length>0;
if(op==='gt'||op==='lt'){var n=parseFloat(g[0]);return !isNaN(n)&&(op==='gt'?n>v:n<v)}return g.some(function(x){return v.indexOf(x)>=0})}
function run(){for(var i=0;i<45;i++){var ch=false;w.forEach(function(d){var s=ok(d);if(d.hidden!==!s){ch=true;d.hidden=!s;[].forEach.call(d.querySelectorAll('input,select,textarea'),function(e){e.disabled=!s;if(d.getAttribute('data-req')==='1'&&e.type!=='checkbox')e.required=s})}});if(!ch)break}}
f.addEventListener('input',run);f.addEventListener('change',run);run()})();`;
/** The CSP source for the script above ('sha256-…'): core allows exactly this and nothing else. */
export const FORM_SCRIPT_HASH = `sha256-${createHash('sha256').update(FORM_SCRIPT).digest('base64')}`;

export function formPage(f: Row, fields: Row[], action: string, business: string): string {
  const parts: string[] = [];
  const keys = arr<string>(f.field_keys);
  const labelOf = (k: string) => BUILTIN[k]?.label ?? (fields.find((y) => y.key === k)?.label as string) ?? k;
  let anyCond = false;
  for (const k of keys) {
    const b = BUILTIN[k];
    if (b) {
      const req = b.required ? ' required' : '';
      parts.push(`<label for="f_${esc(k)}">${esc(b.label)}${b.required ? ' <span class="req">*</span>' : ''}</label>` +
        (b.type === 'textarea' ? `<textarea id="f_${esc(k)}" name="${esc(k)}" maxlength="2000"${req}></textarea>` : `<input id="f_${esc(k)}" name="${esc(k)}" type="${b.type}" maxlength="200"${req}${k === 'phone' ? ' inputmode="tel"' : ''}>`));
      continue;
    }
    const x = fields.find((y) => y.key === k);
    if (!x) continue;
    const cond = condOf(x);
    const on = cond && keys.includes(cond.field) ? cond : null;
    // a conditional field is never "required" in the HTML (it may be hidden): the script sets it while shown, the server checks
    const id = `f_${esc(k)}`, req = x.required && !on ? ' required' : '', star = (x.required ? ' <span class="req">*</span>' : '') + (on ? ` <span class="hint">(${esc(condText(on, labelOf))})</span>` : '');
    const opts = arr<string>(x.options);
    const at = parts.length;
    switch (x.type) {
      case 'dropdown': parts.push(`<label for="${id}">${esc(x.label)}${star}</label><select id="${id}" name="${esc(k)}"${req}><option value="">Choose…</option>${opts.map((o) => `<option>${esc(o)}</option>`).join('')}</select>`); break;
      case 'multiselect': parts.push(`<label>${esc(x.label)}${star}</label><div class="opt">${opts.map((o) => `<label><input type="checkbox" name="${esc(k)}" value="${esc(o)}">${esc(o)}</label>`).join('')}</div>`); break;
      case 'checkbox': parts.push(`<div class="opt"><label><input type="checkbox" name="${esc(k)}" value="yes"${req}> ${esc(x.label)}${star}</label></div>`); break;
      case 'number': parts.push(`<label for="${id}">${esc(x.label)}${star}</label><input id="${id}" name="${esc(k)}" type="number" step="any"${req}>`); break;
      case 'date': parts.push(`<label for="${id}">${esc(x.label)}${star}</label><input id="${id}" name="${esc(k)}" type="date"${req}>`); break;
      case 'email': parts.push(`<label for="${id}">${esc(x.label)}${star}</label><input id="${id}" name="${esc(k)}" type="email"${req}>`); break;
      case 'phone': parts.push(`<label for="${id}">${esc(x.label)}${star}</label><input id="${id}" name="${esc(k)}" type="tel" inputmode="tel"${req}>`); break;
      case 'photo': parts.push(`<label for="${id}">${esc(x.label)}${star}</label><input id="${id}" name="${esc(k)}" type="url" placeholder="Link to the photo (https://…)"${req}>`); break;
      case 'location': parts.push(`<label for="${id}">${esc(x.label)}${star}</label><input id="${id}" name="${esc(k)}" type="text" placeholder="Area, city or a Google Maps link"${req}>`); break;
      default: parts.push(`<label for="${id}">${esc(x.label)}${star}</label><input id="${id}" name="${esc(k)}" type="text" maxlength="500"${req}>`);
    }
    if (on) {
      anyCond = true;
      const v = on.op === 'gt' || on.op === 'lt' ? Number(on.value) : on.op === 'not_empty' ? null
        : (Array.isArray(on.value) ? on.value : on.op === 'one_of' ? String(on.value ?? '').split(',') : [String(on.value ?? '')]).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
      parts[at] = `<div data-if="${esc(on.field)}" data-op="${esc(on.op)}" data-v="${esc(JSON.stringify(v))}"${x.required ? ' data-req="1"' : ''}>${parts[at]}</div>`;
    }
  }
  const title = (f.title as string) || (business ? `Contact ${business}` : 'Contact us');
  return page(title, `<form id="lf" class="card" method="post" action="${esc(action)}"><h1>${esc(title)}</h1>${f.intro ? `<p class="intro">${esc(f.intro)}</p>` : ''}
${parts.join('\n')}
<div class="hp" aria-hidden="true"><label>Website<input name="website" tabindex="-1" autocomplete="off"></label></div>
<button type="submit">Send</button><p class="muted">${business ? `Sent to ${esc(business)}. ` : ''}Your details are used only to contact you about your enquiry.</p></form>`, anyCond ? FORM_SCRIPT : '');
}

export function thanksPage(f: Row, business: string): string {
  return page('Thank you', `<div class="card"><h1>Thank you!</h1><p class="intro">${esc((f.thank_you as string) || `We have your details${business ? ` — ${business} will contact you soon` : ' and will contact you soon'}.`)}</p></div>`);
}
export function errorPage(message: string): string {
  return page('Please check', `<div class="card"><h1>Please check</h1><p class="intro">${esc(message)}</p><p class="muted">Go back and try again.</p></div>`);
}
