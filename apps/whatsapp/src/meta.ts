/**
 * Sending through Meta's WhatsApp Cloud API (Graph API). Receiving is core's job: Meta calls ONE address for the platform,
 * signed with the platform's app secret; core checks it and forwards each workspace's messages here (the `inbound` operation).
 * Written from Meta's documented contract; re-check the CURRENT Meta docs (API version, fields, policies) before going live.
 */
// ---------------------------------------------------------------- outbound
export class TransientSendError extends Error {}   // network / 429 / 5xx: retry later
export class PermanentSendError extends Error {}   // 4xx: do not retry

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
    if (!res.ok) throw new PermanentSendError(json.error?.message?.slice(0, 200) ?? `provider status ${res.status}`);
    const id = json.messages?.[0]?.id;
    if (!id) throw new PermanentSendError('provider returned no message id');
    return { messageId: id };
  }
}
