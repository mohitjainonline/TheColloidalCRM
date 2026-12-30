import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from '@crm/db';
import { AppError, type SecretVault } from '@crm/shared';
import { assertPublicUrl, defaultLookup, httpsSend, type Lookup, type Send } from '../common/net-safety.js';
import { audit } from '../common/helpers.js';
import { customerScope } from '../identity/perms.js';
import { notify } from '../notifications/routes.js';
import type { EventBus } from '../bus/bus.js';

/**
 * N9b External channel. A business joins its own messaging tool (a separate WhatsApp tool, Interakt / WATI / AiSensy,
 * SMS, Telegram…) to One with a Public API key:
 *  - IN: the tool posts each message from a contact to POST /public/v1/channel/messages. One keeps it in a chat thread
 *    (matched to a customer by phone; optionally a new lead for an unknown contact) and publishes the channel-agnostic
 *    `channel.message_in` event, so Workflow triggers (message.in) and Helpdesk (open ticket / keyword) see it like WhatsApp.
 *  - OUT: when a person or a workflow replies on the thread, One POSTs a signed "send this message" webhook to the tool's
 *    URL (X-One-Timestamp + X-One-Signature = HMAC-SHA256(secret, `${timestamp}.${body}`)), retried with backoff.
 *  - STATUS: the tool reports sent / delivered / read / failed to POST /public/v1/channel/status.
 * One itself never runs an unofficial WhatsApp connection: it only talks to the business's tool.
 */
export const CHANNEL_KINDS = ['whatsapp', 'sms', 'telegram', 'other'] as const;
export const OUT_STATUSES = ['sent', 'delivered', 'read', 'failed'] as const;
const MAX_ATTEMPTS = 6;
const backoffSec = (attempts: number) => Math.min(3600, 30 * 2 ** attempts);   // 1 min, 2, 4, 8, 16, 32
const RANK: Record<string, number> = { queued: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

export interface FoundCustomer { id: string; name: string | null; assignedUserId: string | null }
export interface ChannelDeps {
  adminPool: Pool; vault: SecretVault; bus?: Pick<EventBus, 'publish'>;
  /** the customer with this WhatsApp / phone number (E.164), as one of the business's people would find it */
  findCustomer?: (tid: string, phone: string) => Promise<FoundCustomer | null>;
  /** make a lead (Leads app) as the key's person; null when the business has no Leads app */
  createLead?: (tid: string, lead: { name: string; phone: string | null; message: string }) => Promise<string | null>;
  send?: Send; lookup?: Lookup;
}
export interface ChannelIn { channelId?: string; from: { id: string; phone?: string | null; name?: string | null }; text: string; messageId?: string | null }

const PUBLIC = `c.id, c.name, c.kind, c.webhook_url AS "webhookUrl", (c.secret_enc IS NOT NULL) AS "hasSecret", c.new_contact_lead AS "newContactLead",
  c.enabled, c.created_at AS "createdAt"`;
const e164 = (v: string | null | undefined): string | null => {
  if (!v) return null;
  const d = v.replace(/[\s()-]/g, '');
  const p = d.startsWith('+') ? d : /^\d{10}$/.test(d) ? `+91${d}` : `+${d}`;
  return /^\+[1-9]\d{7,14}$/.test(p) ? p : null;
};

export class ExternalChannels {
  private send: Send; private lookup: Lookup;
  constructor(private d: ChannelDeps) { this.send = d.send ?? httpsSend; this.lookup = d.lookup ?? defaultLookup; }
  private aad = (tid: string, id: string) => `${tid}:extchannel:${id}`;

  // ------------------------------------------------------------------ set-up (Settings → API → External channel)
  async list(tid: string) {
    return (await this.d.adminPool.query(`SELECT ${PUBLIC} FROM ext_channels c WHERE c.tenant_id=$1 ORDER BY c.created_at`, [tid])).rows;
  }

  private async checkUrl(url: string | null | undefined): Promise<string | null> {
    if (!url) return null;
    try { return (await assertPublicUrl(url, this.lookup)).toString(); } catch (e) { throw new AppError(400, 'bad_url', (e as Error).message); }
  }

  /** Makes a channel; its webhook signing secret is shown once. */
  async create(tid: string, by: string, b: { name: string; kind?: string; webhookUrl?: string | null; newContactLead?: boolean }) {
    const url = await this.checkUrl(b.webhookUrl);
    const id = randomUUID();
    const secret = `onew_${randomBytes(32).toString('base64url')}`;
    const { data, keyVersion } = this.d.vault.encrypt(secret, this.aad(tid, id));
    try {
      await this.d.adminPool.query(
        `INSERT INTO ext_channels (id, tenant_id, name, kind, webhook_url, secret_enc, key_version, new_contact_lead, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, tid, b.name, b.kind ?? 'other', url, data, keyVersion, !!b.newContactLead, by]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new AppError(409, 'name_taken', 'A channel with this name exists');
      throw e;
    }
    await audit(this.d.adminPool as unknown as PoolClient, tid, by, 'ext_channel.create', 'ext_channel', id, { name: b.name, kind: b.kind ?? 'other' });
    return { channel: (await this.list(tid)).find((c) => c.id === id), webhookSecret: secret };
  }

  async update(tid: string, by: string, id: string, b: { name?: string; webhookUrl?: string | null; newContactLead?: boolean; enabled?: boolean; newSecret?: boolean }) {
    const sets: string[] = []; const vals: unknown[] = [id, tid];
    const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col}=$${vals.length}`); };
    if (b.name !== undefined) set('name', b.name);
    if (b.webhookUrl !== undefined) set('webhook_url', await this.checkUrl(b.webhookUrl));
    if (b.newContactLead !== undefined) set('new_contact_lead', b.newContactLead);
    if (b.enabled !== undefined) set('enabled', b.enabled);
    let secret: string | undefined;
    if (b.newSecret) {
      secret = `onew_${randomBytes(32).toString('base64url')}`;
      const { data, keyVersion } = this.d.vault.encrypt(secret, this.aad(tid, id));
      set('secret_enc', data); set('key_version', keyVersion);
    }
    if (!sets.length) throw new AppError(400, 'nothing_to_change', 'Nothing to change');
    const r = await this.d.adminPool.query(`UPDATE ext_channels SET ${sets.join(', ')} WHERE id=$1 AND tenant_id=$2`, vals);
    if (!r.rowCount) throw new AppError(404, 'not_found', 'Channel not found');
    await audit(this.d.adminPool as unknown as PoolClient, tid, by, 'ext_channel.update', 'ext_channel', id, { fields: Object.keys(b) });
    return { channel: (await this.list(tid)).find((c) => c.id === id), ...(secret ? { webhookSecret: secret } : {}) };
  }

  // ------------------------------------------------------------------ threads (people)
  /** Threads this person sees (N1b): everyone sees unknown contacts; a customer's thread only who sees that customer. */
  async threads(tid: string, uid: string, q: { channelId?: string; limit?: number } = {}) {
    const scope = await customerScope(this.d.adminPool, tid, uid);
    const r = await this.d.adminPool.query(
      `SELECT t.id, t.channel_id AS "channelId", c.name AS "channelName", t.contact_ref AS "contactId", t.contact_name AS "contactName", t.phone,
              t.customer_id AS "customerId", t.lead_id AS "leadId", t.last_at AS "lastAt", t.unread,
              (SELECT left(m.body, 140) FROM ext_messages m WHERE m.thread_id=t.id ORDER BY m.created_at DESC LIMIT 1) AS "lastText"
         FROM ext_threads t JOIN ext_channels c ON c.id=t.channel_id
        WHERE t.tenant_id=$1 AND ($2::uuid IS NULL OR t.channel_id=$2) AND ($3::uuid[] IS NULL OR t.customer_id IS NULL OR t.assigned_user_id = ANY($3))
        ORDER BY t.last_at DESC LIMIT $4`, [tid, q.channelId ?? null, scope ?? null, Math.min(q.limit ?? 50, 200)]);
    return r.rows;
  }

  private async threadFor(tid: string, uid: string | null, id: string) {
    const t = (await this.d.adminPool.query<{ id: string; channel_id: string; customer_id: string | null; assigned_user_id: string | null; contact_ref: string; phone: string | null; contact_name: string | null }>(
      'SELECT * FROM ext_threads WHERE id=$1 AND tenant_id=$2', [id, tid])).rows[0];
    if (!t) throw new AppError(404, 'not_found', 'Conversation not found');
    if (uid && t.customer_id) {
      const scope = await customerScope(this.d.adminPool, tid, uid);
      if (scope && !(t.assigned_user_id && scope.includes(t.assigned_user_id))) throw new AppError(404, 'not_found', 'Conversation not found');
    }
    return t;
  }

  async messages(tid: string, uid: string | null, threadId: string, o: { limit?: number; before?: string } = {}) {
    await this.threadFor(tid, uid, threadId);
    const rows = (await this.d.adminPool.query(
      `SELECT id, direction, body AS text, status, error, external_id AS "externalId", sent_by AS "sentBy", created_at AS "createdAt", updated_at AS "updatedAt"
         FROM ext_messages WHERE thread_id=$1 AND tenant_id=$2 AND ($3::timestamptz IS NULL OR created_at < $3) ORDER BY created_at DESC LIMIT $4`,
      [threadId, tid, o.before ?? null, Math.min(o.limit ?? 50, 200)])).rows;
    if (uid) await this.d.adminPool.query('UPDATE ext_threads SET unread=0 WHERE id=$1', [threadId]);
    return rows.reverse();
  }

  /** A reply on the thread (a person, a workflow or the API): queued and sent to the tool's webhook at once. */
  async reply(tid: string, threadId: string, text: string, by: { userId?: string | null; via: 'person' | 'workflow' | 'api'; checkUser?: boolean }) {
    const t = await this.threadFor(tid, by.checkUser ? by.userId ?? null : null, threadId);
    const ch = (await this.d.adminPool.query<{ enabled: boolean; webhook_url: string | null }>('SELECT enabled, webhook_url FROM ext_channels WHERE id=$1', [t.channel_id])).rows[0]!;
    if (!ch.enabled) throw new AppError(409, 'channel_off', 'This channel is switched off');
    if (!ch.webhook_url) throw new AppError(409, 'no_webhook', 'This channel has no webhook URL to send replies to (Settings → API → External channel)');
    const id = randomUUID();
    await this.d.adminPool.query(
      `INSERT INTO ext_messages (id, tenant_id, thread_id, direction, body, status, next_attempt_at, sent_by_user, sent_by) VALUES ($1,$2,$3,'out',$4,'queued',now(),$5,$6)`,
      [id, tid, threadId, text, by.userId ?? null, by.via]);
    await this.d.adminPool.query('UPDATE ext_threads SET last_at=now() WHERE id=$1', [threadId]);
    await this.deliverOne(id).catch(() => {});
    return (await this.d.adminPool.query(`SELECT id, direction, body AS text, status, error, created_at AS "createdAt" FROM ext_messages WHERE id=$1`, [id])).rows[0];
  }

  // ------------------------------------------------------------------ in (Public API)
  async receive(tid: string, b: ChannelIn, o: { createLead?: ChannelDeps["createLead"] } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
    const chans = (await this.d.adminPool.query<{ id: string; enabled: boolean; new_contact_lead: boolean; name: string }>(
      'SELECT id, enabled, new_contact_lead, name FROM ext_channels WHERE tenant_id=$1 AND ($2::uuid IS NULL OR id=$2)', [tid, b.channelId ?? null])).rows;
    if (!chans.length) throw new AppError(404, 'channel_not_found', b.channelId ? 'No such channel in this business' : 'Make an External channel first (Settings → API)');
    if (chans.length > 1) throw new AppError(400, 'channel_required', 'This business has more than one channel: send channelId');
    const ch = chans[0]!;
    if (!ch.enabled) throw new AppError(409, 'channel_off', 'This channel is switched off');
    const phone = e164(b.from.phone ?? (/^\+?\d[\d\s()-]{7,}$/.test(b.from.id) ? b.from.id : null));
    const name = b.from.name?.trim() || null;
    const customer = phone && this.d.findCustomer ? await this.d.findCustomer(tid, phone).catch(() => null) : null;

    const c = await this.d.adminPool.connect();
    let threadId: string, msgId: string, isNewThread = false, leadId: string | null = null;
    try {
      await c.query('BEGIN');
      const th = (await c.query<{ id: string; lead_id: string | null; xmax: string }>(
        `INSERT INTO ext_threads (id, tenant_id, channel_id, contact_ref, contact_name, phone, customer_id, assigned_user_id, unread)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1)
         ON CONFLICT (channel_id, contact_ref) DO UPDATE SET last_at=now(), unread=ext_threads.unread+1,
           contact_name=COALESCE(EXCLUDED.contact_name, ext_threads.contact_name), phone=COALESCE(EXCLUDED.phone, ext_threads.phone),
           customer_id=COALESCE(EXCLUDED.customer_id, ext_threads.customer_id), assigned_user_id=COALESCE(EXCLUDED.assigned_user_id, ext_threads.assigned_user_id)
         RETURNING id, lead_id, xmax::text`,
        [randomUUID(), tid, ch.id, b.from.id, name, phone, customer?.id ?? null, customer?.assignedUserId ?? null])).rows[0]!;
      threadId = th.id; isNewThread = th.xmax === '0'; leadId = th.lead_id;
      if (b.messageId) {
        const dup = (await c.query<{ id: string }>(`SELECT id FROM ext_messages WHERE thread_id=$1 AND direction='in' AND external_id=$2`, [threadId, b.messageId])).rows[0];
        if (dup) { await c.query('ROLLBACK'); return { status: 200, body: { id: dup.id, threadId, duplicate: true } }; }
      }
      msgId = randomUUID();
      await c.query(`INSERT INTO ext_messages (id, tenant_id, thread_id, direction, body, external_id, status) VALUES ($1,$2,$3,'in',$4,$5,'received')`,
        [msgId, tid, threadId, b.text, b.messageId ?? null]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }

    // an unknown contact's first message: a lead, when the channel says so and the business has Leads
    const createLead = o.createLead ?? this.d.createLead;
    if (ch.new_contact_lead && !customer && !leadId && createLead) {
      leadId = await createLead(tid, { name: name ?? phone ?? b.from.id, phone, message: b.text.slice(0, 2000) }).catch(() => null);
      if (leadId) await this.d.adminPool.query('UPDATE ext_threads SET lead_id=$2 WHERE id=$1', [threadId, leadId]);
    }
    // the same event shape as WhatsApp's message in, so Workflow and Helpdesk need nothing channel-specific
    await this.d.bus?.publish('core', [{ eventId: msgId, tenantId: tid, type: 'channel.message_in', payload: {
      channel: 'external', channelId: ch.id, channelName: ch.name, threadId, messageId: msgId, externalId: b.messageId ?? null,
      customerId: customer?.id ?? null, customerName: customer?.name ?? name, phone, contactId: b.from.id, leadId, text: b.text.slice(0, 4000) } }]);
    if (isNewThread)
      await notify(this.d.adminPool, tid, 'core', { kind: 'channel.new_contact', title: `New chat on ${ch.name}`, body: `${(customer?.name ?? name ?? phone ?? b.from.id).slice(0, 60)}: ${b.text.slice(0, 120)}`,
        perm: 'comms.read', link: '/app/chats#external', groupKey: `ext-new:${ch.id}` }).catch(() => {});
    return { status: 201, body: { id: msgId, threadId, customerId: customer?.id ?? null, leadId, duplicate: false } };
  }

  /** The tool says what happened to a message One asked it to send. Status only moves forward (failed always wins). */
  async status(tid: string, b: { messageId: string; status: typeof OUT_STATUSES[number]; externalId?: string | null; error?: string | null }) {
    const m = (await this.d.adminPool.query<{ status: string }>(`SELECT status FROM ext_messages WHERE id=$1 AND tenant_id=$2 AND direction='out'`, [b.messageId, tid])).rows[0];
    if (!m) throw new AppError(404, 'not_found', 'No such outgoing message');
    if ((RANK[b.status] ?? 0) > (RANK[m.status] ?? 0))
      await this.d.adminPool.query(`UPDATE ext_messages SET status=$3, external_id=COALESCE($4, external_id), error=$5, next_attempt_at=NULL, updated_at=now() WHERE id=$1 AND tenant_id=$2`,
        [b.messageId, tid, b.status, b.externalId ?? null, b.status === 'failed' ? (b.error ?? 'failed').slice(0, 300) : null]);
    return { id: b.messageId, status: (RANK[b.status] ?? 0) > (RANK[m.status] ?? 0) ? b.status : m.status };
  }

  // ------------------------------------------------------------------ out (webhook to the tool)
  /** One signed POST for one queued message; on failure it waits (backoff) and after 6 tries it is failed. */
  async deliverOne(id: string): Promise<void> {
    const m = (await this.d.adminPool.query<{ id: string; tenant_id: string; body: string; attempts: number; created_at: Date; thread_id: string; channel_id: string;
      contact_ref: string; phone: string | null; contact_name: string | null; customer_id: string | null; webhook_url: string | null; secret_enc: Buffer | null; key_version: number | null; enabled: boolean }>(
      `UPDATE ext_messages m SET next_attempt_at = now() + interval '2 minutes' FROM ext_threads t JOIN ext_channels c ON c.id=t.channel_id
        WHERE m.id=$1 AND m.status='queued' AND t.id=m.thread_id
        RETURNING m.id, m.tenant_id, m.body, m.attempts, m.created_at, m.thread_id, t.channel_id, t.contact_ref, t.phone, t.contact_name, t.customer_id,
                  c.webhook_url, c.secret_enc, c.key_version, c.enabled`, [id])).rows[0];
    if (!m) return;
    const fail = (err: string, final: boolean) => this.d.adminPool.query(
      `UPDATE ext_messages SET attempts=attempts+1, error=$2, status=$3, next_attempt_at=$4, updated_at=now() WHERE id=$1`,
      [m.id, err.slice(0, 300), final ? 'failed' : 'queued', final ? null : new Date(Date.now() + backoffSec(m.attempts + 1) * 1000)]);
    if (!m.enabled || !m.webhook_url || !m.secret_enc || !m.key_version) { await fail(!m.enabled ? 'Channel switched off' : 'No webhook URL', true); return; }
    const secret = this.d.vault.decrypt(m.secret_enc, m.key_version, this.aad(m.tenant_id, m.channel_id));
    const body = JSON.stringify({ type: 'message.send', id: m.id, channelId: m.channel_id, threadId: m.thread_id,
      to: { id: m.contact_ref, phone: m.phone, name: m.contact_name }, customerId: m.customer_id, text: m.body, createdAt: m.created_at.toISOString() });
    const t = Math.floor(Date.now() / 1000);
    let err: string | null = null;
    try {
      await assertPublicUrl(m.webhook_url, this.lookup);
      const r = await this.send(m.webhook_url, { 'content-type': 'application/json', 'user-agent': 'One-Channel/1', 'x-one-timestamp': String(t),
        'x-one-signature': createHmac('sha256', secret).update(`${t}.${body}`).digest('hex'), 'x-one-message-id': m.id }, body, 10_000);
      if (r.status < 200 || r.status >= 300) err = `HTTP ${r.status}`;
    } catch (e) { err = (e as Error).message || 'failed'; }
    if (!err) {
      await this.d.adminPool.query(`UPDATE ext_messages SET attempts=attempts+1, status='sent', error=NULL, next_attempt_at=NULL, updated_at=now() WHERE id=$1 AND status='queued'`, [m.id]);
      return;
    }
    const final = m.attempts + 1 >= MAX_ATTEMPTS;
    await fail(err, final);
    if (final) await notify(this.d.adminPool, m.tenant_id, 'core', { kind: 'channel.failed', title: 'A reply could not be sent', body: `Your messaging tool did not take a reply (${err.slice(0, 80)}).`,
      perm: 'integration.manage', link: '/app/settings#api', groupKey: `ext-fail:${m.channel_id}` }).catch(() => {});
  }

  /** Worker: queued messages whose time has come; also forgets messages older than 90 days. */
  async deliverDue(limit = 50): Promise<number> {
    const ids = (await this.d.adminPool.query<{ id: string }>(`SELECT id FROM ext_messages WHERE status='queued' AND next_attempt_at <= now() ORDER BY next_attempt_at LIMIT $1`, [limit])).rows;
    for (const r of ids) await this.deliverOne(r.id).catch(() => {});
    if (Math.random() < 0.01) {
      await this.d.adminPool.query(`DELETE FROM ext_messages WHERE created_at < now() - interval '90 days'`);
      await this.d.adminPool.query(`DELETE FROM ext_threads t WHERE last_at < now() - interval '90 days' AND NOT EXISTS (SELECT 1 FROM ext_messages m WHERE m.thread_id=t.id)`);
      await this.d.adminPool.query(`DELETE FROM api_idempotency WHERE created_at < now() - interval '1 day'`);
    }
    return ids.length;
  }
}
