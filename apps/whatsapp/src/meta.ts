/**
 * Sending through Meta's WhatsApp Cloud API (Graph API). Receiving is core's job: Meta calls ONE address for the platform,
 * signed with the platform's app secret; core checks it and forwards each workspace's messages here (the `inbound` operation).
 * Written from Meta's documented contract; re-check the CURRENT Meta docs (API version, fields, policies) before going live.
 */
// ---------------------------------------------------------------- outbound
export class TransientSendError extends Error {}   // network / 429 / 5xx: retry later
export class PermanentSendError extends Error {}   // 4xx: do not retry

/**
 * Meta's error as a short, safe code. Meta's own text is never stored or shown: it can repeat the access token
 * ("Malformed access token EAAB…"). Codes from Meta's Cloud API error reference.
 */
export function sendErrorCode(code: number | undefined, status: number): string {
  switch (code) {
    case 190: return 'access_token_invalid';            // expired, revoked or malformed token: reconnect the number
    case 10: case 200: case 3: return 'permission_missing';
    case 131030: return 'recipient_not_allowed';         // test numbers only send to the numbers added in Meta
    case 131026: return 'recipient_unreachable';         // not on WhatsApp, or an old app version
    case 131047: return 'outside_24h_window_template_required';
    case 132000: return 'template_values_mismatch';       // number of values differs from the template's variables
    case 132001: return 'template_not_found';             // not in this language, or not approved yet
    case 132005: return 'template_text_too_long';
    case 132007: return 'template_policy';                 // the filled-in text breaks WhatsApp's rules
    case 132012: return 'template_values_format';
    case 132015: return 'template_paused';
    case 132016: return 'template_disabled';
    case 131049: return 'marketing_not_delivered';        // Meta held back a marketing message to keep the customer's experience
    case 131050: return 'customer_stopped_marketing';     // the customer turned off marketing messages from you
    case 131056: return 'too_many_to_this_number';
    case 368: return 'number_restricted';
    case 133010: return 'number_not_registered';
    case 100: return 'bad_request';
    default: return code ? `meta_error_${code}` : `provider_status_${status}`;
  }
}

export interface TemplateMessage { name: string; language: string; components: Record<string, unknown>[] }
export interface WhatsAppSender {
  sendText(a: { accessToken: string; phoneNumberId: string; to: string; body: string }): Promise<{ messageId: string }>;
  /** An approved template (P40): the only kind of message WhatsApp allows outside the 24-hour window. */
  sendTemplate?(a: { accessToken: string; phoneNumberId: string; to: string; template: TemplateMessage }): Promise<{ messageId: string }>;
}

export class MetaGraphSender implements WhatsAppSender {
  constructor(private readonly version: string, private readonly fetchImpl: typeof fetch = fetch) {}

  sendText(a: { accessToken: string; phoneNumberId: string; to: string; body: string }): Promise<{ messageId: string }> {
    return this.post(a, { type: 'text', text: { body: a.body, preview_url: false } });
  }
  sendTemplate(a: { accessToken: string; phoneNumberId: string; to: string; template: TemplateMessage }): Promise<{ messageId: string }> {
    return this.post(a, { type: 'template', template: { name: a.template.name, language: { code: a.template.language }, ...(a.template.components.length ? { components: a.template.components } : {}) } });
  }
  private async post(a: { accessToken: string; phoneNumberId: string; to: string }, message: Record<string, unknown>): Promise<{ messageId: string }> {
    let res: Response;
    try {
      res = await this.fetchImpl(`https://graph.facebook.com/${this.version}/${encodeURIComponent(a.phoneNumberId)}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${a.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: a.to, ...message }),
        signal: AbortSignal.timeout(10_000)
      });
    } catch {
      throw new TransientSendError('network error or timeout');
    }
    if (res.status === 429 || res.status >= 500) throw new TransientSendError(`provider status ${res.status}`);
    const json = (await res.json().catch(() => ({}))) as { messages?: { id?: string }[]; error?: { message?: string; code?: number } };
    if (!res.ok) throw new PermanentSendError(sendErrorCode(json.error?.code, res.status));
    const id = json.messages?.[0]?.id;
    if (!id) throw new PermanentSendError('provider returned no message id');
    return { messageId: id };
  }
}
