import PgBoss from 'pg-boss';
import { createPool, withTenant, withTx } from '@crm/db';
import { SecretVault, loadConfig } from '@crm/shared';
import { pokeWhatsAppFlush } from './modules/whatsapp/routes.js';
import { pokeApp } from './modules/apps-clients/poke.js';
import { drain as drainInbound } from './modules/inbound/buffer.js';
import { DataRouter } from './modules/datastore/router.js';
import { pollOutboxOnce } from './modules/events/outbox.js';
import { EntitlementGate } from './modules/marketplace/entitlements.js';
import { Marketplace } from './modules/marketplace/service.js';
import { BillingService, billingConfig } from './modules/saas-billing/service.js';
import { CouponService } from './modules/saas-billing/coupons.js';
import { RazorpayPlatformHttp } from './modules/saas-billing/razorpay.js';
import { EventBus, bridgeLegacyEvent } from './modules/bus/bus.js';
import { ExternalChannels } from './modules/public-api/external-channel.js';
import { loadSigningKey, parseEndpoints } from './modules/gateway/gateway.js';
import { parseDevApps } from './modules/marketplace/registry.js';
import { GoogleSheets } from './modules/datastore/google.js';
import { AdminDriveBackups } from './modules/admin/drive-backups.js';
import path from 'node:path';

/**
 * Background worker: same codebase/image as the API.
 *  - pg-boss (Postgres-backed queue) replaces Redis/RabbitMQ for the single-server setup.
 *  - Outbox poller moves committed outbox_events into queues (reliable event publishing).
 *  - Tenant work runs on the RLS-enforced pool via withTenant(job.data.tenantId).
 */
const config = loadConfig();
if (!config.DATABASE_ADMIN_URL || !config.DATABASE_OWNER_URL) throw new Error('DATABASE_ADMIN_URL and DATABASE_OWNER_URL are required for the worker');

const appPool = createPool(config.DATABASE_URL, 5);
const adminPool = createPool(config.DATABASE_ADMIN_URL, 3); // cross-tenant outbox scan only

const vault = new SecretVault(config.MASTER_KEY);
const router = new DataRouter({ controlPool: appPool, adminPool, vault });
// SaaS billing: time-based subscription changes (trial end, grace end, read-only period, cancel at period end)
const bcfg = billingConfig(config);
const rzp = config.RAZORPAY_PLATFORM_KEY_ID && config.RAZORPAY_PLATFORM_KEY_SECRET ? new RazorpayPlatformHttp(config.RAZORPAY_PLATFORM_KEY_ID, config.RAZORPAY_PLATFORM_KEY_SECRET) : undefined;
const billingOn = !!(rzp && bcfg.keyId && bcfg.webhookSecret);
const gate = new EntitlementGate(adminPool, { billingOn }); // each tenant's business data: their own database, or the platform database
const marketplace = new Marketplace({ adminPool, pool: appPool, vault, gate, billing: { on: billingOn, cancelProvider: (id, atEnd) => rzp ? rzp.cancelSubscription(id, atEnd) : Promise.resolve() } });
const coupons = new CouponService({ adminPool, marketplace });
const billing = new BillingService({ adminPool, marketplace, gate, razorpay: rzp, config: bcfg, coupons });
// app event bus: deliveries to app containers; events of the modules still inside core are bridged onto it
const bus = new EventBus({ adminPool, gate, signingKey: loadSigningKey(config.CORE_SIGNING_KEY), devApps: parseDevApps(config.DEV_APPS),
  endpoints: parseEndpoints(config.APP_ENDPOINTS), timeoutMs: config.GATEWAY_TIMEOUT_MS });

const boss = new PgBoss(config.DATABASE_OWNER_URL); // pg-boss manages its own `pgboss` schema
boss.on('error', (e) => console.error('pg-boss error', e.message));
await boss.start();

const QUEUE_EVENTS = 'domain-events';
await boss.createQueue(QUEUE_EVENTS);

await boss.work<{ eventId: string; tenantId: string; eventType: string; entityId: string | null; payload: unknown }>(
  QUEUE_EVENTS,
  { batchSize: config.WORKER_CONCURRENCY },
  async (jobs) => {
    for (const job of jobs) {
      const { tenantId, eventType, eventId, entityId, payload } = job.data;
      await withTenant(appPool, tenantId, async (c) => {
        // apps in their own containers get it through the bus, the Webhooks app (P19) included
        // apps in their own containers that consume this event get it through the bus (strangler bridge)
        await bridgeLegacyEvent(bus, { eventId, tenantId, eventType, entityId, payload });
        // TODO: other module handlers (workflows, notifications, ...)
      });
    }
  }
);

let stopping = false;
async function pollOutbox(): Promise<void> {
  while (!stopping) {
    try {
      const sent = await pollOutboxOnce({ adminPool, pool: router, publish: (e) => boss.send(QUEUE_EVENTS, e, { singletonKey: e.eventId }).then(() => undefined) });
      if (sent === 0) await new Promise((r) => setTimeout(r, 2000));
    } catch (e) {
      console.error('outbox poll failed', (e as Error).message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}
void pollOutbox();

// retry path for queued WhatsApp messages (the webhook already tries once right after commit)
const whatsappKey = loadSigningKey(config.CORE_SIGNING_KEY);
const whatsappTarget = { endpoints: parseEndpoints(config.APP_ENDPOINTS), timeoutMs: config.GATEWAY_TIMEOUT_MS };
// WhatsApp retries: the WhatsApp app of each workspace with a connected number sends what is still queued (P17)
const flushTimer = setInterval(() => { pokeWhatsAppFlush({ adminPool, gate, signingKey: whatsappKey, ...whatsappTarget }).catch((e) => console.error('whatsapp flush failed', (e as Error).message)); }, 15000);

let busBusy = false;
const busTimer = setInterval(() => {
  if (busBusy) return; busBusy = true;
  bus.deliverDue().catch((e) => console.error('app event delivery failed', (e as Error).message)).finally(() => { busBusy = false; });
}, 2000);

const lifecycleTimer = setInterval(() => {
  billing.runLifecycle().catch((e) => console.error('billing lifecycle failed', (e as Error).message));
  coupons.remind().catch((e) => console.error('coupon reminders failed', (e as Error).message));   // 7 days before a coupon ends
}, 10 * 60_000);

// N9b External channel: replies the business's messaging tool has not taken yet are sent again (backoff, 6 tries)
const channels = new ExternalChannels({ adminPool, vault });
let channelBusy = false;
const channelTimer = setInterval(() => {
  if (channelBusy) return; channelBusy = true;
  channels.deliverDue().catch((e) => console.error('external channel delivery failed', (e as Error).message)).finally(() => { channelBusy = false; });
}, 15000);

// webhook deliveries (Connect other tools, P19): the app sends what is due for each workspace that has it
const webhookTimer = setInterval(() => { pokeApp({ adminPool, gate, signingKey: whatsappKey, ...whatsappTarget }, 'webhooks', 'deliver').catch((e) => console.error('webhook delivery failed', (e as Error).message)); }, 10000);

// N5: the Marketing app's tick every minute (scheduled campaigns, sending at the set pace, statuses and replies)
let marketingBusy = false;
const marketingTimer = setInterval(() => {
  if (marketingBusy) return; marketingBusy = true;
  pokeApp({ adminPool, gate, signingKey: whatsappKey, ...whatsappTarget }, 'marketing', 'tick').catch((e) => console.error('marketing tick failed', (e as Error).message)).finally(() => { marketingBusy = false; });
}, 60_000);
// N4: the Leads app's tick every minute (follow-up reminders, escalation up the reporting line, IndiaMART reads)
let leadsBusy = false;
const leadsTimer = setInterval(() => {
  if (leadsBusy) return; leadsBusy = true;
  pokeApp({ adminPool, gate, signingKey: whatsappKey, ...whatsappTarget }, 'leads', 'tick').catch((e) => console.error('leads tick failed', (e as Error).message)).finally(() => { leadsBusy = false; });
}, 60_000);
// N10: the Helpdesk app's tick every minute (rating questions out, late tickets marked + escalated, solved → closed, NPS)
let helpdeskBusy = false;
const helpdeskTimer = setInterval(() => {
  if (helpdeskBusy) return; helpdeskBusy = true;
  pokeApp({ adminPool, gate, signingKey: whatsappKey, ...whatsappTarget }, 'helpdesk', 'tick').catch((e) => console.error('helpdesk tick failed', (e as Error).message)).finally(() => { helpdeskBusy = false; });
}, 60_000);
// N21: the Workflow app's tick every minute (queued runs, waits that are over, schedules, invoices coming due)
let workflowBusy = false;
const workflowTimer = setInterval(() => {
  if (workflowBusy) return; workflowBusy = true;
  pokeApp({ adminPool, gate, signingKey: whatsappKey, ...whatsappTarget }, 'workflow', 'tick').catch((e) => console.error('workflow tick failed', (e as Error).message)).finally(() => { workflowBusy = false; });
}, 60_000);
// Email (N7): new mail into each business's index and scheduled mail sent; the app reads a mailbox at most every 2 minutes
let emailBusy = false;
const emailTimer = setInterval(() => {
  if (emailBusy) return; emailBusy = true;
  pokeApp({ adminPool, gate, signingKey: whatsappKey, ...whatsappTarget }, 'email', 'sync').catch((e) => console.error('email sync failed', (e as Error).message)).finally(() => { emailBusy = false; });
}, 60_000);

// events from WhatsApp / payment gateways that an app could not take right away (P28): handed over in order
let inboundBusy = false;
const inboundTimer = setInterval(() => {
  if (inboundBusy) return; inboundBusy = true;
  drainInbound({ adminPool, vault, gate, signingKey: whatsappKey, ...whatsappTarget })
    .then((r) => { if (r.delivered || r.expired || r.dropped) console.log('inbound buffer', JSON.stringify(r)); })
    .catch((e) => console.error('inbound buffer failed', (e as Error).message)).finally(() => { inboundBusy = false; });
}, 15000);

// N13: what the host prepared (daily encrypted backup set, the one-time archive, daily cleaned + encrypted logs) goes to the owner's Google Drive
const adminDrive = new AdminDriveBackups({ adminPool, vault, platformDir: config.PLATFORM_DIR ?? path.join(config.STORAGE_LOCAL_PATH, '_platform'),
  google: new GoogleSheets({ adminPool, vault, config: { clientId: config.GOOGLE_CLIENT_ID, clientSecret: config.GOOGLE_CLIENT_SECRET, redirectUrl: config.GOOGLE_REDIRECT_URL } }) });
let backupBusy = false;
const backupTimer = setInterval(() => {
  if (backupBusy) return; backupBusy = true;
  adminDrive.runPending('schedule').then((r) => {
    if (r.uploaded) console.log('offsite backup uploaded', r.uploaded);
    if (r.archive) console.log('offsite archive uploaded', r.archive);
    if (r.logs.length) console.log('offsite logs uploaded', r.logs.length);
    if (r.error) console.error('offsite upload failed', r.error);
  })
    .catch((e) => console.error('offsite backup failed', (e as Error).message)).finally(() => { backupBusy = false; });
}, 5 * 60_000);

const shutdown = async () => {
  stopping = true;
  clearInterval(flushTimer);
  clearInterval(channelTimer);
  clearInterval(backupTimer);
  clearInterval(inboundTimer);
  clearInterval(webhookTimer);
  clearInterval(emailTimer);
  clearInterval(leadsTimer);
  clearInterval(helpdeskTimer);
  clearInterval(workflowTimer);
  clearInterval(marketingTimer);
  clearInterval(lifecycleTimer);
  clearInterval(busTimer);
  await boss.stop({ graceful: true });
  await router.close();
  await appPool.end();
  await adminPool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
console.log('worker started');
