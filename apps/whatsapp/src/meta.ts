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
    case 131056: return 'too_many_to_this_number';
    case 368: return 'number_restricted';
    case 133010: return 'number_not_registered';
    case 100: return 'bad_request';
    default: return code ? `meta_error_${code}` : `provider_status_${status}`;
  }
}

export interface WhatsAppSender {
  sendText(a: { accessToken: string; phoneNumberId: string; to: string; body: string }): Promise<{ messageId: string }>;
}

export class MetaGraphSender implements WhatsAppSender {
  constructor(private readonly version: string, private readonly fetchImpl: typeof fetch = fetch) {}

  async sendText(a: { accessToken: string; phoneNumberId: string; to: string; body: string }): Promise<{ messageId: string }> {
    let res: Response;
    try {
      res = await this.fetchImpl(`https://graph.facebook.com/${this.version}/${encodeURIComponent(a.phoneNumberId)}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${a.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: a.to, type: 'text', text: { body: a.body, preview_url: false } }),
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
