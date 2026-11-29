import type { PoolClient } from 'pg';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { emptyState, runBot, type BotState } from './bot.js';
import type { InboundMessage, StatusUpdate } from './meta.js';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import type { Inventory } from '../apps-clients/inventory.js';

export interface IngestDeps { pool: DataPool; adminPool: Pool; gate?: EntitlementGate; inventory: Pick<Inventory, 'createOrder' | 'recentOrders'> }

const PROVIDER = 'meta_whatsapp';

/** Which tenant owns this business number? Only CONNECTED accounts route messages (disconnect = stop processing). */
async function routeAccount(adminPool: Pool, phoneNumberId: string) {
  return (await adminPool.query<{ id: string; tenant_id: string }>(
    `SELECT wa.id, wa.tenant_id FROM wa_accounts wa JOIN connections c ON c.id = wa.connection_id
      WHERE wa.phone_number_id=$1 AND c.status='connected'`, [phoneNumberId])).rows[0];
}

const queue = (c: PoolClient, tenantId: string, conversationId: string, body: string, force = false) =>
  c.query(`INSERT INTO messages (tenant_id, conversation_id, direction, type, body, status, payload, created_at) VALUES ($1,$2,'out','text',$3,'queued',$4, clock_timestamp())`, // clock_timestamp: now() is frozen per transaction, which would scramble in/out order
    [tenantId, conversationId, body, force ? JSON.stringify({ force: true }) : null]);

/**
 * Process ONE inbound message inside a single tenant transaction:
 * dedupe → identify customer by verified sender number → store → (consent | bot) → queue replies.
 * Returns the tenant id if replies were queued (caller flushes after commit).
 */
export async function ingestInbound(d: IngestDeps, m: InboundMessage): Promise<{ result: string; tenantId?: string }> {
  const account = await routeAccount(d.adminPool, m.phoneNumberId);
  if (!account) return { result: 'ignored_unknown_number' };
  if (d.gate && !(await d.gate.has(account.tenant_id, 'whatsapp'))) return { result: 'ignored_app_off' }; // the app was switched off: messages are not processed

  return withTenant(d.pool, account.tenant_id, async (c) => {
    // dedupe: Meta re-delivers; the same wamid must never be processed twice (same tx => a crash lets Meta retry)
    const first = await c.query('INSERT INTO processed_events (provider, external_event_id, tenant_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1',
      [PROVIDER, m.id, account.tenant_id]);
    if (!first.rowCount) return { result: 'duplicate' };

    const phone = `+${m.from}`;
    const customer = (await c.query<{ id: string; business_name: string }>(
      `SELECT id, business_name FROM customers WHERE whatsapp_number=$1 AND deleted_at IS NULL`, [phone])).rows[0];

    const conv = (await c.query<{ id: string; state: BotState }>(
      `INSERT INTO conversations (tenant_id, customer_id, channel, wa_account_id, contact_address, window_expires_at, last_message_at)
       VALUES ($1,$2,'whatsapp',$3,$4, now() + interval '24 hours', now())
       ON CONFLICT (tenant_id, channel, wa_account_id, contact_address)
       DO UPDATE SET window_expires_at = now() + interval '24 hours', last_message_at = now(), customer_id = COALESCE(EXCLUDED.customer_id, conversations.customer_id)
       RETURNING id, state`, [account.tenant_id, customer?.id ?? null, account.id, phone])).rows[0]!;

    await c.query(`INSERT INTO messages (tenant_id, conversation_id, direction, type, body, provider_message_id, status, created_at) VALUES ($1,$2,'in',$3,$4,$5,'delivered', clock_timestamp())`,
      [account.tenant_id, conv.id, m.type, m.text ?? null, m.id]);

    // --- unknown sender: never auto-create a customer or reveal anything; hand over to the team
    if (!customer) {
      await queue(c, account.tenant_id, conv.id, 'Thanks for contacting us. This number is not registered yet, our team will get in touch with you shortly.', true);
      await c.query(`INSERT INTO outbox_events (tenant_id, event_type, entity_id, payload) VALUES ($1,'whatsapp.unknown_contact',$2,$3)`,
        [account.tenant_id, conv.id, JSON.stringify({ phone, name: m.profileName ?? null })]);
      return { result: 'unknown_contact', tenantId: account.tenant_id };
    }

    // --- consent: the customer wrote to us first (opt-in source recorded once); STOP / START respected
    const text = (m.text ?? '').trim();
    const word = text.toLowerCase();
    const last = (await c.query<{ status: string }>(
      `SELECT status FROM consents WHERE tenant_id=$1 AND customer_id=$2 AND channel='whatsapp' ORDER BY recorded_at DESC, id DESC LIMIT 1`, [account.tenant_id, customer.id])).rows[0];
    const setConsent = (status: 'opted_in' | 'opted_out', source: string) =>
      c.query(`INSERT INTO consents (tenant_id, customer_id, channel, status, source) VALUES ($1,$2,'whatsapp',$3,$4)`, [account.tenant_id, customer.id, status, source]);

    if (['stop', 'unsubscribe', 'opt out', 'optout'].includes(word)) {
      await setConsent('opted_out', 'whatsapp_keyword');
      await queue(c, account.tenant_id, conv.id, 'You have been unsubscribed and will not receive further messages. Reply START to subscribe again.', true);
      return { result: 'opted_out', tenantId: account.tenant_id };
    }
    if (word === 'start' || word === 'subscribe') {
      await setConsent('opted_in', 'whatsapp_keyword');
      await queue(c, account.tenant_id, conv.id, 'Welcome back! Send "menu" to see what you can do.');
      return { result: 'opted_in', tenantId: account.tenant_id };
    }
    if (!last) await setConsent('opted_in', 'inbound_message');
    if (last?.status === 'opted_out') return { result: 'ignored_opted_out' }; // they wrote but are opted out: stay silent until START

    if (m.type !== 'text' || !text) {
      await queue(c, account.tenant_id, conv.id, 'I can only read text messages for now. Send "menu" to see what you can do.');
      return { result: 'unsupported_type', tenantId: account.tenant_id };
    }

    const out = await runBot({ c, tenantId: account.tenant_id, customer, state: conv.state?.cart ? conv.state : emptyState(), text, messageId: m.id, inventory: d.inventory });
    for (const r of out.replies) await queue(c, account.tenant_id, conv.id, r);
    await c.query('UPDATE conversations SET state=$2 WHERE id=$1', [conv.id, JSON.stringify(out.state)]);
    return { result: out.orderId ? 'order_created' : 'handled', tenantId: account.tenant_id };
  });
}

/** Delivery receipts: monotonic (queued < sent < delivered < read), out-of-order callbacks can't move status backwards. */
export async function applyStatus(d: IngestDeps, s: StatusUpdate): Promise<void> {
  const account = await routeAccount(d.adminPool, s.phoneNumberId); // which tenant (and so which database) owns this message
  if (!account) return;
  if (d.gate && !(await d.gate.has(account.tenant_id, 'whatsapp'))) return;
  await withTenant(d.pool, account.tenant_id, async (c) => {
    if (s.status === 'failed') {
      await c.query(`UPDATE messages SET status='failed', error=$2 WHERE provider_message_id=$1 AND direction='out' AND status IN ('queued','sent')`, [s.id, s.errorTitle ?? 'delivery_failed']);
      return;
    }
    await c.query(
      `UPDATE messages SET status=$2 WHERE provider_message_id=$1 AND direction='out'
          AND array_position(ARRAY['queued','sent','delivered','read'], status) < array_position(ARRAY['queued','sent','delivered','read'], $2)`, [s.id, s.status]);
  });
}
