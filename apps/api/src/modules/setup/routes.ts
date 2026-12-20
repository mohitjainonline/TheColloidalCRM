import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Pool } from '@crm/db';
import { requirePerm } from '../identity/guards.js';
import { audit } from '../common/helpers.js';
import { callAppOp, type AppOpDeps } from '../apps-clients/app-op.js';
import { BUSINESS_TYPES, PRESETS, appsFor, guessType, type BusinessType, type LeadField } from './presets.js';

/**
 * N20 Setup Assistant (owner 2026-12-20). A few answers → One sets the business up through its OWN APIs (called here
 * with the person's own login, so every rule, permission check and audit applies as if they clicked it): apps, roles,
 * employees (employee code / email invite), a team, Leads stages + fields, Helpdesk categories, Email templates.
 * WhatsApp starter templates are only suggested (the owner sends them to Meta once WhatsApp is connected).
 * Running it again never doubles anything (existing apps / roles / people / teams / templates are kept).
 * AI is optional: with the AI app and a key it reads "what do you sell"; without, presets and a keyword guess.
 */
const fieldSchema = z.object({ key: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/), label: z.string().trim().min(1).max(80),
  type: z.enum(['text', 'number', 'phone', 'email', 'dropdown', 'multiselect', 'date', 'checkbox', 'location']), options: z.array(z.string().trim().min(1).max(80)).max(50).optional() });
const applyBody = z.object({
  type: z.enum(BUSINESS_TYPES as [BusinessType, ...BusinessType[]]),
  sells: z.string().trim().max(300).optional(),
  employees: z.array(z.object({ name: z.string().trim().min(1).max(120), role: z.string().min(1).max(40), email: z.string().trim().email().max(254).optional(), phone: z.string().trim().max(30).optional() })).max(20).default([]),
  orderFrom: z.array(z.enum(['whatsapp', 'phone', 'shop', 'indiamart', 'website', 'ads', 'email'])).max(7).default([]),
  gst: z.boolean().default(true),
  dataWhere: z.enum(['one', 'sheet']).default('one'),
  leadFields: z.array(fieldSchema).max(15).optional()        // from the AI suggestion, checked again here
}).strict();
type Step = { step: string; status: 'ok' | 'skipped' | 'failed'; detail: string };

export async function setupRoutes(app: FastifyInstance, d: AppOpDeps & { adminPool: Pool }): Promise<void> {
  const can = { preHandler: requirePerm('team.manage') };

  app.get('/v1/setup', can, async (req) => {
    const s = (await d.adminPool.query<{ settings: { setupAssistant?: unknown } | null }>('SELECT settings FROM tenants WHERE id=$1', [req.user.tid])).rows[0]?.settings;
    return { done: s?.setupAssistant ?? null, presets: BUSINESS_TYPES.map((t) => { const p = PRESETS[t];
      return { type: t, label: p.label, labelHi: p.labelHi, apps: p.apps, staff: p.staff, team: p.team, leadStages: p.leadStages, leadFields: p.leadFields,
        helpdesk: p.helpdesk.map((h) => h.label), whatsappStarters: p.whatsappStarters, emailTemplates: p.emailTemplates.map((e) => e.name), productColumns: p.productColumns }; }) };
  });

  // "what do you sell" → a business type and Leads fields: AI when the business has it set up, else a keyword guess
  app.post('/v1/setup/suggest', can, async (req) => {
    const { sells } = z.object({ sells: z.string().trim().min(2).max(300) }).strict().parse(req.body);
    const fallback = { type: guessType(sells), leadFields: null as LeadField[] | null, source: 'preset' as 'preset' | 'ai' };
    if (!(await d.gate.access(req.user.tid, 'ai'))) return fallback;
    try {
      const r = await callAppOp<{ type?: string; leadFields?: unknown }>(d, 'ai', 'setup_assist', req.user.tid, { sells, types: BUSINESS_TYPES }, req.user.sub);
      const type = BUSINESS_TYPES.includes(r.type as BusinessType) ? r.type as BusinessType : fallback.type;
      const fields = z.array(fieldSchema).max(15).safeParse(r.leadFields);
      return { type, leadFields: fields.success ? fields.data : null, source: 'ai' as const };
    } catch { return fallback; }   // no key, provider down, limit: presets still work
  });

  app.post('/v1/setup/apply', can, async (req) => {
    const b = applyBody.parse(req.body);
    const p = PRESETS[b.type];
    const steps: Step[] = [];
    const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) => app.inject({ method, url, payload: payload as object,
      headers: { authorization: String(req.headers.authorization ?? ''), 'idempotency-key': randomUUID(), 'content-type': 'application/json' } });
    const err = (r: { statusCode: number; json: () => unknown }) => { try { return (r.json() as { error?: { message?: string } }).error?.message ?? `HTTP ${r.statusCode}`; } catch { return `HTTP ${r.statusCode}`; } };

    // 1. apps
    const wanted = appsFor(p, b.orderFrom);
    const store = (await call('GET', '/v1/marketplace/apps')).json() as { data?: { slug: string; installed: boolean }[] };
    const installed = new Set((store.data ?? []).filter((a) => a.installed).map((a) => a.slug));
    for (const slug of wanted) {
      if (installed.has(slug)) { steps.push({ step: `app:${slug}`, status: 'skipped', detail: 'already added' }); continue; }
      const r = await call('POST', `/v1/marketplace/apps/${slug}/subscribe`, { withDependencies: true });
      if (r.statusCode < 300) { for (const s of (r.json() as { added?: string[] }).added ?? [slug]) installed.add(s); steps.push({ step: `app:${slug}`, status: 'ok', detail: 'added (free trial)' }); }
      else steps.push({ step: `app:${slug}`, status: 'failed', detail: err(r) });
    }
    if (b.dataWhere === 'sheet') steps.push({ step: 'data', status: 'skipped', detail: 'Google Sheet needs your Google sign-in: App Store → app → Database → Google Sheet' });
    if (b.gst) steps.push({ step: 'gst', status: 'skipped', detail: 'Add your GSTIN in Settings → Business details (it goes on every invoice)' });

    // 2. roles: the ready-made ones under the names this business uses (only those its people need)
    const rolesRes = (await call('GET', '/v1/roles')).json() as { roles?: { id: string; name: string; isSystem: boolean; permissions: string[] }[] };
    const roles = rolesRes.roles ?? [];
    const roleIdFor = new Map<string, string>();
    for (const key of new Set(b.employees.map((e) => e.role))) {
      const sr = p.staff.find((s) => s.key === key);
      if (!sr) { steps.push({ step: `role:${key}`, status: 'failed', detail: 'unknown role for this business type' }); continue; }
      const existing = roles.find((r) => r.name.toLowerCase() === sr.label.toLowerCase());
      if (existing) { roleIdFor.set(key, existing.id); steps.push({ step: `role:${sr.label}`, status: 'skipped', detail: 'already there' }); continue; }
      const base = roles.find((r) => r.isSystem && r.name === sr.role);
      if (!base) { steps.push({ step: `role:${sr.label}`, status: 'failed', detail: `no ready-made role ${sr.role}` }); continue; }
      const r = await call('POST', '/v1/roles', { name: sr.label, permissions: base.permissions });
      if (r.statusCode < 300) { roleIdFor.set(key, (r.json() as { id: string }).id); steps.push({ step: `role:${sr.label}`, status: 'ok', detail: `made (like ${sr.role})` }); }
      else { roleIdFor.set(key, base.id); steps.push({ step: `role:${sr.label}`, status: 'skipped', detail: `using ready-made ${sr.role}: ${err(r)}` }); }
    }

    // 3. people: email → invite; else employee code (they set their own PIN through the link)
    const teamList = (await call('GET', '/v1/team')).json() as { members?: { id: string; name: string | null }[] };
    const have = new Map((teamList.members ?? []).map((m) => [String(m.name ?? '').toLowerCase(), m.id]));
    const salesIds: string[] = [];
    const people: { name: string; code?: string; link?: string }[] = [];
    for (const e of b.employees) {
      const roleId = roleIdFor.get(e.role);
      const sales = ['salesperson', 'sales_manager'].includes(p.staff.find((s) => s.key === e.role)?.role ?? '');
      const known = have.get(e.name.toLowerCase());
      if (known) { if (sales) salesIds.push(known); steps.push({ step: `person:${e.name}`, status: 'skipped', detail: 'already in the team' }); continue; }
      if (!roleId) { steps.push({ step: `person:${e.name}`, status: 'failed', detail: 'no role' }); continue; }
      const r = await call('POST', '/v1/team', { name: e.name, roleId, method: e.email ? 'email' : 'ecode', ...(e.email ? { email: e.email } : {}) });
      if (r.statusCode < 300) {
        const j = r.json() as { member?: { id: string; employeeCode?: string | null }; link?: { url: string } | null };
        if (j.member?.id && sales) salesIds.push(j.member.id);
        people.push({ name: e.name, code: j.member?.employeeCode ?? undefined, link: j.link?.url });
        steps.push({ step: `person:${e.name}`, status: 'ok', detail: e.email ? 'invite link made' : `employee code ${j.member?.employeeCode ?? ''}`.trim() });
      } else steps.push({ step: `person:${e.name}`, status: 'failed', detail: err(r) });
    }

    // 4. a team for the sales people
    if (salesIds.length) {
      const teams = (await call('GET', '/v1/teams')).json() as { data?: { id: string; name: string }[] };
      if ((teams.data ?? []).some((t) => t.name.toLowerCase() === p.team.toLowerCase())) steps.push({ step: `team:${p.team}`, status: 'skipped', detail: 'already there' });
      else { const r = await call('POST', '/v1/teams', { name: p.team, kind: 'other', members: salesIds });
        steps.push({ step: `team:${p.team}`, status: r.statusCode < 300 ? 'ok' : 'failed', detail: r.statusCode < 300 ? `${salesIds.length} people` : err(r) }); }
    }

    // 5. Leads: stages + this business's own fields
    if (installed.has('leads')) {
      const r = await call('PUT', '/v1/apps/leads/stages', p.leadStages);
      steps.push({ step: 'leads:stages', status: r.statusCode < 300 ? 'ok' : 'failed', detail: r.statusCode < 300 ? p.leadStages.map((s) => s.label).join(' → ') : err(r) });
      for (const f of b.leadFields ?? p.leadFields) {
        const fr = await call('POST', '/v1/apps/leads/fields', { key: f.key, label: f.label, type: f.type, ...(f.options ? { options: f.options } : {}), required: false, inList: false });
        steps.push({ step: `leads:field:${f.key}`, status: fr.statusCode < 300 ? 'ok' : 'failed', detail: fr.statusCode < 300 ? f.label : err(fr) });
      }
    } else steps.push({ step: 'leads', status: 'skipped', detail: 'Leads app not added' });

    // 6. Helpdesk categories + times
    if (installed.has('helpdesk')) {
      const r = await call('PUT', '/v1/apps/helpdesk/categories', p.helpdesk.map((h) => ({ ...h, teamId: null })));
      steps.push({ step: 'helpdesk:categories', status: r.statusCode < 300 ? 'ok' : 'failed', detail: r.statusCode < 300 ? p.helpdesk.map((h) => h.label).join(', ') : err(r) });
    } else steps.push({ step: 'helpdesk', status: 'skipped', detail: 'Helpdesk app not added' });

    // 7. Email templates (the ones not there yet)
    if (installed.has('email')) {
      const list = (await call('GET', '/v1/apps/email/templates')).json() as { data?: { name: string }[] };
      const names = new Set((list.data ?? []).map((t) => t.name.toLowerCase()));
      for (const t of p.emailTemplates) {
        if (names.has(t.name.toLowerCase())) { steps.push({ step: `email:${t.name}`, status: 'skipped', detail: 'already there' }); continue; }
        const r = await call('POST', '/v1/apps/email/templates', t);
        steps.push({ step: `email:${t.name}`, status: r.statusCode < 300 ? 'ok' : 'failed', detail: r.statusCode < 300 ? 'template made' : err(r) });
      }
    } else steps.push({ step: 'email', status: 'skipped', detail: 'Email app not added' });

    // 8. WhatsApp: starters suggested only (Meta approval is the owner's step once WhatsApp is connected)
    if (installed.has('whatsapp')) steps.push({ step: 'whatsapp:templates', status: 'skipped', detail: `suggested: ${p.whatsappStarters.join(', ')} — WhatsApp → Templates → ready-made, after connecting your number` });

    const summary = { type: b.type, at: new Date().toISOString(), orderFrom: b.orderFrom, gst: b.gst, dataWhere: b.dataWhere, people: b.employees.length, sells: b.sells ?? null };
    const c = await d.adminPool.connect();
    try {
      await c.query(`UPDATE tenants SET settings = COALESCE(settings, '{}'::jsonb) || jsonb_build_object('setupAssistant', $2::jsonb) WHERE id=$1`, [req.user.tid, JSON.stringify(summary)]);
      await audit(c, req.user.tid, req.user.sub, 'setup.assistant_applied', 'tenant', req.user.tid, { type: b.type, ok: steps.filter((s) => s.status === 'ok').length, failed: steps.filter((s) => s.status === 'failed').length });
    } finally { c.release(); }
    return { steps, people, productColumns: p.productColumns };
  });
}

