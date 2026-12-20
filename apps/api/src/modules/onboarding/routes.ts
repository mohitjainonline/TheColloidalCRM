import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DataPool, Pool } from '@crm/db';
import { hasPermission } from '@crm/shared';
import { authenticate } from '../identity/guards.js';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import type { Inventory } from '../apps-clients/inventory.js';
import type { ProductsPlace } from '../apps-clients/products.js';
import type { CustomersPlace } from '../apps-clients/customers.js';
import { callAppOp, type AppOpDeps } from '../apps-clients/app-op.js';
import { workspaceCounts } from '../workspace/routes.js';

/**
 * N15 (owner 2026-12-18): the setup checklist on Home. Every step's "done" comes from real data each time (counts,
 * connected accounts, the apps' own yes/no `setup` operation), never from a tick the person made, so it cannot go
 * stale. What is stored (memberships.onboarding, migration 029) is only the person's own "closed / opened" choice.
 *   - people who set the business up (team.manage or settings.manage): the full checklist, only the steps of the apps
 *     the business has (an app it has not added has no step; "Choose your apps" leads there);
 *   - everyone else: a short "where your work is" card for the apps they have and may use; nothing to tick.
 * Each step: an English title and text, a Hindi line (`hi`), and where one click takes them.
 */
export interface Step { key: string; title: string; text: string; hi: string; href: string; cta: string; done: boolean }
type Deps = AppOpDeps & { adminPool: Pool; data: DataPool; gate: EntitlementGate; inventory: Pick<Inventory, 'counts'>; products?: ProductsPlace; customers?: CustomersPlace };

const SETUP = new Set(['team.manage', 'settings.manage']);

export async function onboardingSteps(d: Deps, tid: string, uid: string, perms: string[]): Promise<{ mode: 'setup' | 'staff'; steps: Step[] }> {
  const visible = await d.gate.visible(tid);
  const has = (slug: string) => visible.has(slug);
  const can = (p: string) => hasPermission(perms, p);
  const setupMode = [...SETUP].some(can);

  if (!setupMode) {
    // staff: where their own work is (no progress, nothing to tick)
    const s: Step[] = [];
    const add = (show: boolean, key: string, title: string, text: string, hi: string, href: string, cta: string) => { if (show) s.push({ key, title, text, hi, href, cta, done: false }); };
    add(has('leads') && can('leads.read'), 'my_leads', 'Your leads', 'Call, WhatsApp or email a lead from its page; set the next follow-up there.', 'Aapke leads: lead ke page se call, WhatsApp ya email karein, aur agla follow-up wahin rakhein.', '/app/x/leads', 'Open leads');
    add(has('customers') && can('customer.read'), 'my_customers', 'Your customers', 'The customers you look after, with their prices and orders.', 'Aapke customers: unke daam aur orders yahan.', '/app/customers', 'Open customers');
    add(has('whatsapp') && can('comms.read'), 'my_chats', 'WhatsApp chats', 'Reply to customers who message the business number.', 'WhatsApp chats: business number par aaye messages ka jawab yahan.', '/app/x/whatsapp', 'Open chats');
    add(has('inventory') && can('order.create'), 'my_orders', 'Orders', 'Take an order: pick the customer and products; prices are worked out for you.', 'Orders: customer aur products chunein, daam apne aap lagta hai.', '/app/x/inventory/orders', 'Open orders');
    add(has('email') && can('email.send'), 'my_mail', 'Email', 'The business mailbox: mail from your customers and leads.', 'Email: aapke customers aur leads ke mail.', '/app/x/email', 'Open email');
    return { mode: 'staff', steps: s };
  }

  // what is set up, from real data (a business database that does not answer counts as "not yet")
  const app = <T,>(slug: string, fallback: T) => (has(slug) ? callAppOp<T>(d, slug, 'setup', tid, {}).catch(() => fallback) : Promise.resolve(fallback));
  const [counts, prof, conns, team, pay, mail, leads] = await Promise.all([
    workspaceCounts(d, tid, visible),
    d.adminPool.query<{ legal_name: string | null; gstin: string | null; sc: string | null; setup: string | null }>(`SELECT legal_name, gstin, settings->>'stateCode' AS sc, settings->'setupAssistant'->>'type' AS setup FROM tenants WHERE id=$1`, [tid]),
    d.adminPool.query<{ kind: string }>(`SELECT DISTINCT kind FROM connections WHERE tenant_id=$1 AND status <> 'disconnected' AND kind IN ('whatsapp', 'ai')`, [tid]),
    d.adminPool.query<{ n: number }>(`SELECT count(*)::int AS n FROM memberships WHERE tenant_id=$1 AND status <> 'deactivated'`, [tid]),
    app('payments', { upi: false }), app('email', { mailbox: false }), app('leads', { source: false })
  ]);
  const t = prof.rows[0];
  const kinds = new Set(conns.rows.map((r) => r.kind));
  const steps: Step[] = [];
  const add = (show: boolean, s: Step) => { if (show) steps.push(s); };
  // N20: a few questions and One sets the business up (apps, roles, people, team, Leads / Helpdesk / Email)
  add(can('team.manage'), { key: 'setup', title: 'Set up One for your business', text: 'Answer a few questions; One adds the right apps, roles, your team and ready-made settings.', hi: 'Kuch sawaal, aur One aapke business ke hisaab se apne aap set ho jayega.', href: '/app/setup', cta: 'Start set-up', done: !!t?.setup });
  add(can('settings.manage'), { key: 'details', title: 'Add your business details', text: 'Your name, GST number and state appear on every invoice.', hi: 'Business ka naam, GST aur state: har invoice par aate hain.', href: '/app/settings', cta: 'Add details', done: !!(t?.legal_name && (t.gstin || t.sc)) });
  add(can('plugin.manage'), { key: 'apps', title: 'Choose your apps', text: 'Start with Customers and Products; add the rest when you need them.', hi: 'Apps chunein: Customers aur Products se shuru karein.', href: '/app/apps', cta: 'Open App Store', done: [...visible].some((s) => s !== 'hello' && !s.startsWith('demo-')) });
  add(has('products'), { key: 'product', title: 'Add your first product', text: 'What you sell, with its price and GST rate (or import a CSV).', hi: 'Pehla product daalein: daam aur GST ke saath.', href: '/app/products', cta: 'Add a product', done: (counts?.products ?? 0) > 0 });
  add(has('customers'), { key: 'customer', title: 'Add your first customer', text: 'The businesses you sell to (or import a CSV).', hi: 'Pehla customer daalein.', href: '/app/customers', cta: 'Add a customer', done: (counts?.customers ?? 0) > 0 });
  add(has('whatsapp'), { key: 'whatsapp', title: 'Connect your WhatsApp number', text: 'Customers order and chat on your own business number.', hi: 'Apna WhatsApp Business number jodein.', href: '/app/apps?setup=whatsapp', cta: 'Connect WhatsApp', done: kinds.has('whatsapp') });
  add(has('payments'), { key: 'upi', title: 'Add your UPI ID', text: 'Payments come straight to your own UPI ID, with a QR and a pay link on every invoice.', hi: 'Apna UPI ID daalein: paisa seedha aapke khate me.', href: '/app/x/payments/upi/settings', cta: 'Add UPI ID', done: pay.upi });
  add(can('team.manage'), { key: 'team', title: 'Add a team member', text: 'Give your staff their own login and role (email, or an employee code + PIN).', hi: 'Team member jodein: apna login aur role.', href: '/app/settings#team', cta: 'Add a member', done: (team.rows[0]?.n ?? 1) > 1 });
  add(has('ai'), { key: 'ai', title: 'Connect your AI', text: 'Free with a Google Gemini key, or one button with OpenRouter.', hi: 'AI jodein: Google Gemini ki free key se.', href: '/app/apps?setup=ai', cta: 'Connect AI', done: kinds.has('ai') });
  add(has('email'), { key: 'email', title: 'Connect your business mailbox', text: 'Read and send the business mail from One, linked to customers and leads.', hi: 'Business ka mailbox jodein.', href: '/app/x/email', cta: 'Connect mailbox', done: mail.mailbox });
  add(has('leads'), { key: 'leads', title: 'Connect a lead source', text: 'IndiaMART, Facebook lead ads, Google Ads, your website form, a webhook or a CSV.', hi: 'Leads kahan se aate hain, wo jodein (IndiaMART, form, webhook…).', href: '/app/x/leads/sources', cta: 'Connect a source', done: leads.source });
  return { mode: 'setup', steps };
}

export async function onboardingRoutes(app: FastifyInstance, d: Deps): Promise<void> {
  const state = async (tid: string, uid: string) => ((await d.adminPool.query<{ onboarding: Record<string, unknown> }>(
    'SELECT onboarding FROM memberships WHERE tenant_id=$1 AND user_id=$2', [tid, uid])).rows[0]?.onboarding ?? {}) as { dismissedAt?: string };

  app.get('/v1/onboarding', { preHandler: authenticate }, async (req) => {
    const [{ mode, steps }, s] = await Promise.all([onboardingSteps(d, req.user.tid, req.user.sub, req.user.perms), state(req.user.tid, req.user.sub)]);
    const done = steps.filter((x) => x.done).length;
    return { mode, steps, done, total: mode === 'setup' ? steps.length : 0, dismissed: !!s.dismissedAt };
  });

  // close the card ("Later") or open it again (Help menu); only this person's choice, in this business
  app.post('/v1/onboarding', { preHandler: authenticate }, async (req) => {
    const b = z.object({ dismissed: z.boolean() }).strict().parse(req.body);
    await d.adminPool.query(
      `UPDATE memberships SET onboarding = CASE WHEN $3 THEN onboarding || jsonb_build_object('dismissedAt', now()) ELSE onboarding - 'dismissedAt' END
        WHERE tenant_id=$1 AND user_id=$2`, [req.user.tid, req.user.sub, b.dismissed]);
    return { dismissed: b.dismissed };
  });
}
