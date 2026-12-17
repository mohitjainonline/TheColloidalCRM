import { z } from 'zod';
import qrcode from 'qrcode-generator';

/**
 * Lead page actions (2026-12-17): call, WhatsApp, email from the lead's page.
 *
 * Click-to-call: only where the provider publishes an official API for it. Exotel does ("Connect Two Numbers",
 * developer.exotel.com/docs/voice-v1/api-reference/connect-two-numbers, read 2026-12-17):
 *   POST https://<subdomain>/v1/Accounts/<account_sid>/Calls/connect   (HTTP Basic: API key : API token)
 *   From = the number called first (the salesperson), To = the customer, CallerId = the business's ExoPhone;
 *   optional Record, StatusCallback, StatusCallbackContentType=application/json, StatusCallbackEvents, CustomField (≤128).
 *   Response JSON { Call: { Sid, Status, … } }; errors { RestException: { Status, Message } }.
 *   Subdomain: api.exotel.com (Singapore) or api.in.exotel.com (Mumbai).
 *   StatusCallback (…/api-reference/status-callback): POST with CallSid, Status (completed | failed | busy | no-answer),
 *   RecordingUrl; with StatusCallbackEvents also ConversationDuration, Legs, CustomField, From, To, StartTime, EndTime.
 * MyOperator, Knowlarity, Servetel: no public click-to-call reference we could read and trust → the lead page offers
 * the phone's own dialler (tel:) for them; their call webhooks still put calls on the timeline (Lead Sources).
 */
export const EXOTEL_HOSTS = ['api.exotel.com', 'api.in.exotel.com'] as const;
export const DIAL_PROVIDERS = ['exotel'] as const;

export const dialBody = z.object({
  provider: z.enum(DIAL_PROVIDERS),
  subdomain: z.enum(EXOTEL_HOSTS).default('api.in.exotel.com'),
  accountSid: z.string().trim().regex(/^[A-Za-z0-9_-]{2,80}$/, 'Account SID: letters, digits, - and _'),
  callerId: z.string().trim().regex(/^\+?\d{6,15}$/, 'Your ExoPhone (virtual number), digits only'),
  apiKey: z.string().trim().min(4).max(200),
  apiToken: z.string().trim().min(4).max(200),
  record: z.boolean().default(false)
}).strict();
export type DialConfig = { provider: 'exotel'; subdomain: (typeof EXOTEL_HOSTS)[number]; accountSid: string; callerId: string; record: boolean };

export const callLogBody = z.object({
  outcome: z.enum(['connected', 'no_answer', 'busy', 'wrong_number', 'callback', 'not_interested']),
  note: z.string().trim().max(2000).default(''),
  durationMin: z.coerce.number().min(0).max(600).nullable().optional(),
  nextFollowupAt: z.coerce.date().nullable().optional()
}).strict();
export const OUTCOME_TEXT: Record<string, string> = { connected: 'Spoke', no_answer: 'No answer', busy: 'Busy', wrong_number: 'Wrong number', callback: 'Asked to call back', not_interested: 'Not interested', failed: 'Call failed', dialing: 'Calling…' };

export interface DialResult { ok: boolean; ref?: string; status?: string; message?: string }

/** Exotel "Connect Two Numbers": rings the salesperson first, then connects the lead; the lead sees the ExoPhone. */
export async function exotelConnect(fetchImpl: typeof fetch, cfg: DialConfig, creds: { apiKey: string; apiToken: string }, call: { from: string; to: string; statusUrl: string; customField: string }): Promise<DialResult> {
  if (!(EXOTEL_HOSTS as readonly string[]).includes(cfg.subdomain)) return { ok: false, message: 'Unknown Exotel region' };
  const body = new URLSearchParams({ From: call.from, To: call.to, CallerId: cfg.callerId, StatusCallback: call.statusUrl, StatusCallbackContentType: 'application/json',
    StatusCallbackEvents: 'terminal', CustomField: call.customField.slice(0, 128), ...(cfg.record ? { Record: 'true' } : {}) });
  let res: Response;
  try {
    res = await fetchImpl(`https://${cfg.subdomain}/v1/Accounts/${encodeURIComponent(cfg.accountSid)}/Calls/connect`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Basic ${Buffer.from(`${creds.apiKey}:${creds.apiToken}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body
    });
  } catch { return { ok: false, message: 'Exotel did not answer. Try again in a minute.' }; }
  const j = await res.json().catch(() => null) as { Call?: { Sid?: string; Status?: string }; RestException?: { Status?: number; Message?: string } } | null;
  if (!res.ok || !j?.Call?.Sid) {
    // Exotel's own message (e.g. "Authentication failed…", a number format) helps the business fix it; no secrets in it
    const why = res.status === 401 ? 'Exotel did not accept the API key / token' : res.status === 429 ? 'Exotel says too many calls just now' : (j?.RestException?.Message ?? `Exotel answered ${res.status}`);
    return { ok: false, message: String(why).slice(0, 200) };
  }
  return { ok: true, ref: j.Call.Sid, status: j.Call.Status ?? 'in-progress' };
}

/** Exotel's StatusCallback (JSON, as asked; form data also read) → status, seconds talked, recording. */
export function exotelStatus(raw: string, contentType: string | null): { ref: string | null; status: string; durationSec: number | null; recordingUrl: string | null } {
  let o: Record<string, unknown> = {};
  const t = raw.trim();
  if (t.startsWith('{') || /json/i.test(contentType ?? '')) { try { o = JSON.parse(t) as Record<string, unknown>; } catch { o = {}; } }
  else for (const [k, v] of new URLSearchParams(t)) o[k] = v;
  const s = String(o.Status ?? o.CallStatus ?? '').toLowerCase();
  const n = Number(o.ConversationDuration ?? o.DialCallDuration ?? NaN);
  const rec = typeof o.RecordingUrl === 'string' && /^https:\/\//.test(o.RecordingUrl) ? o.RecordingUrl.slice(0, 500) : null;
  return { ref: typeof o.CallSid === 'string' ? o.CallSid.slice(0, 80) : null, status: s || 'unknown', durationSec: Number.isFinite(n) && n >= 0 ? Math.round(n) : null, recordingUrl: rec };
}
/** completed with talk time = spoke; the provider's other end states as the call-log outcomes */
export const outcomeOf = (status: string, durationSec: number | null) =>
  status === 'completed' ? (durationSec === 0 ? 'no_answer' : 'connected') : status === 'busy' ? 'busy' : status === 'no-answer' ? 'no_answer' : status === 'failed' || status === 'canceled' ? 'failed' : 'dialing';

/** Template values a lead can give (the rest the person types): WhatsApp fields and email variables. */
export function leadValues(l: Record<string, unknown>, business: string) {
  const name = String(l.name ?? '').trim();
  return {
    whatsapp: { 'customer.name': name, 'business.name': business, 'product.name': String(l.product_name ?? '') } as Record<string, string>,
    email: { 'customer.name': name, 'business.name': business } as Record<string, string>
  };
}

/** The lead's number as a QR code (scan it with a phone to dial): an SVG, no colours from outside. */
export function telQr(phone: string): string {
  const q = qrcode(0, 'M');
  q.addData(`tel:${phone}`);
  q.make();
  return q.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
}
