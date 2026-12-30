import { createHmac, randomBytes } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, StoreManager, createAppServer, requirePerm, uuidv7, type CoreClient, type KeyInput, type Records, type RecordsEventHandler, type Row, type StoreManagerOptions, type StoreResolver } from '@crm/app-sdk';
import { CONSUMES, manifest } from './manifest.js';
import { schema } from './schema.js';
import { assertPublicUrl, defaultLookup, httpsSend, type Lookup, type Send } from './safety.js';
import { RECIPES, addDays, allHold, dueSlot, fill, fromEvent, localParts, missing, triggerFits, usesPayLink, workflowBody, type Ctx, type Step, type Trigger } from './engine.js';

export function buildStores(resolver: StoreResolver, maxStores?: number, more: Partial<StoreManagerOptions> = {}): StoreManager {
  return new StoreManager({ manifest, schema, resolver, migrationsDir: '/nonexistent', maxStores, ...more });
}

export const MAX_DEPTH = 3;                 // a workflow's change starting another workflow, at most this deep
export const LOOP_WINDOW_MS = 2 * 60_000;   // an event this soon after a workflow changed the same thing counts as one level deeper
export const BUSINESS_PER_HOUR = 500;
export const MAX_WORKFLOWS = 50;
const LOG_DAYS = 30;

/** Another app's operation, called with the rights of the person who made the workflow (core signs perms + scope). */
export type Ops = <T = unknown>(app: string, op: string, tenantId: string, userId: string, body: object) => Promise<T>;

type Store = Awaited<ReturnType<StoreManager['forTenant']>>;
type LogLine = { at: string; step: number | null; type: string; status: 'ok' | 'skipped' | 'failed' | 'dry' | 'info'; note: string };
const errCode = (e: unknown) => (e as { code?: string }).code ?? '';
const errMsg = (e: unknown) => String((e as Error).message ?? e).slice(0, 300);
const uuid = z.string().uuid();
const PUBLIC = ['id', 'name', 'enabled', 'trigger', 'conditions', 'steps', 'recipe', 'created_by', 'cooldown_hours', 'max_per_hour', 'last_run_at', 'created_at', 'updated_at'] as const;
const pick = (r: Row) => ({ ...Object.fromEntries(PUBLIC.map((k) => [k, r[k] ?? null])), has_webhook_secret: !!r.secret_sealed });
const hasWebhook = (steps: Step[]) => steps.some((s) => s.type === 'webhook');

/**
 * Workflows (N21): trigger → conditions → steps. Triggers are the other apps' own events (or a time); steps are the other
 * apps' own operations (WhatsApp 24-hour rule, STOP and consent stay in the WhatsApp app, mail in the Email app, the AI key
 * in the AI app, lead / ticket rules in theirs). Every step runs with the rights of the person who made the workflow.
 * Safety: loop depth, per-workflow and per-business hourly limits, a per-customer cool-down, dry run, a log of every run.
 */
export function buildWorkflowApp(o: { corePublicKey: KeyInput; stores: StoreManager; core: CoreClient; ops?: Ops; send?: Send; lookup?: Lookup; logger?: boolean; now?: () => Date; autoRun?: boolean }) {
  const { core, stores } = o;
  const now = o.now ?? (() => new Date());
  const send = o.send ?? httpsSend;
  const lookup = o.lookup ?? defaultLookup;
  const ops: Ops = o.ops ?? ((app, op, tenantId, userId, body) => core.call(app, `/${op}`, { tenantId, userId, method: 'POST', body }));

  const zones = new Map<string, { at: number; tz: string; name: string }>();
  const workspace = async (tid: string) => {
    const hit = zones.get(tid);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit;
    const w = await core.workspace.get(tid).catch(() => null);
    const v = { at: Date.now(), tz: w?.timezone || 'Asia/Kolkata', name: w?.displayName || w?.legalName || '' };
    zones.set(tid, v);
    return v;
  };

  // ------------------------------------------------------------------ events → queued runs
  const queue = async (rec: Records, tid: string, wf: Row, eventId: string, ctx: Ctx, subject: string | null, entity: string | null) => {
    let depth = 0;
    if (entity) {
      const since = new Date(now().getTime() - LOOP_WINDOW_MS);
      for (const e of await rec.find('effects', { entity_id: entity, created_at: { gt: since } })) depth = Math.max(depth, Number(e.depth));
    }
    const t = now();
    return rec.insertIfAbsent('runs', { id: uuidv7(), workflow_id: wf.id as string, trigger_type: (wf.trigger as Trigger).type, event_id: eventId, subject, status: 'queued',
      depth, next_step: 0, resume_at: null, context: ctx, log: [], created_at: t, finished_at: null });
  };
  const onEvent: RecordsEventHandler = async ({ rec }, e) => {
    const m = fromEvent(e.type, (e.payload ?? {}) as Record<string, unknown>);
    if (!m) return;
    const wfs = (await rec.find('workflows', { enabled: true })).filter((w) => m.types.includes((w.trigger as Trigger).type));
    for (const wf of wfs) await queue(rec, e.tenantId, wf, e.eventId, m.ctx, m.subject, m.entity);
    if (wfs.length) kick(e.tenantId);
  };
  // runs start a moment after the event is stored (the worker's tick catches anything missed)
  const kicks = new Map<string, NodeJS.Timeout>();
  const kick = (tid: string) => {
    if (o.autoRun === false || kicks.has(tid)) return;
    kicks.set(tid, setTimeout(() => { kicks.delete(tid); stores.forTenant(tid).then((st) => processDue(tid, st)).catch(() => {}); }, 300).unref());
  };

  // ------------------------------------------------------------------ filling the context (as the workflow's maker)
  const enrich = async (tid: string, wf: Row, c: Ctx) => {
    const as = wf.created_by as string;
    if (c.customerId && !c.customer) {
      const cu = await core.customers.get(tid, c.customerId, { asUser: as }).catch(() => null);
      if (cu) c.customer = { id: cu.id, name: cu.business_name, code: cu.code, group: cu.group_name ?? null, group_id: cu.group_id, phone: cu.whatsapp_number, email: cu.email, assigned_user_id: cu.assigned_user_id };
    }
    if (c.leadId && !c.lead) {
      const r = await ops<{ lead: Record<string, unknown> }>('leads', 'wf_lead', tid, as, { action: 'get', leadId: c.leadId }).catch(() => null);
      const l = r?.lead;
      if (l) c.lead = { id: l.id, number: l.number, name: l.name, phone: l.phone ?? null, email: l.email ?? null, stage: l.stage, source: l.source, custom: l.custom ?? {},
        assigned_user_id: l.assigned_user_id ?? l.assignedUserId ?? null, customer_id: l.customer_id ?? l.customerId ?? null };
    }
    if (c.invoiceId && (!c.invoice?.due || !c.invoice?.number)) {
      const inv = await ops<Record<string, unknown>>('inventory', 'get_invoice', tid, as, { invoiceId: c.invoiceId }).catch(() => null);
      const i = (inv?.invoice ?? inv) as Record<string, unknown> | null;
      if (i) c.invoice = { ...c.invoice, number: String(i.invoice_no ?? i.invoiceNo ?? c.invoice?.number ?? ''), due: String(i.due ?? c.invoice?.due ?? ''), dueDate: String(i.due_date ?? i.dueDate ?? c.invoice?.dueDate ?? '').slice(0, 10) };
    }
    const ws = await workspace(tid);
    const l = localParts(now(), ws.tz);
    c.time = { hour: l.hour, weekday: l.weekday, date: l.date };
    c.business = ws.name;
  };

  // ------------------------------------------------------------------ steps
  const subjectPhone = (c: Ctx) => (c.customer?.phone ?? c.lead?.phone ?? null) as string | null;
  type Done = { status: 'ok' | 'skipped'; note: string; effect?: string | null; newLead?: string };
  const runStep = async (tid: string, wf: Row, run: Row, s: Step, c: Ctx, dry: boolean): Promise<Done> => {
    const as = wf.created_by as string;
    const say = (x: string) => ({ status: 'ok' as const, note: dry ? `Would ${x}` : x });
    switch (s.type) {
      case 'whatsapp_text': {
        const text = fill(s.text, c);
        if (c.customerId) { if (!dry) await ops('whatsapp', 'send_text', tid, as, { customerId: c.customerId, text }); return say(`send WhatsApp: "${text.slice(0, 120)}"`); }
        if (c.lead?.phone) { if (!dry) await ops('whatsapp', 'lead_send', tid, as, { phone: c.lead.phone, leadId: c.lead.id, leadName: c.lead.name, text }); return say(`send WhatsApp to the lead: "${text.slice(0, 120)}"`); }
        return { status: 'skipped', note: 'No customer or lead phone to message' };
      }
      case 'channel_reply': {
        const text = fill(s.text, c);
        if (c.message?.channel === 'external' && c.message.threadId) {
          if (!dry) await core.channel.send(tid, { threadId: c.message.threadId, text }, as);
          return say(`reply on the chat: "${text.slice(0, 120)}"`);
        }
        if (c.customerId) { if (!dry) await ops('whatsapp', 'send_text', tid, as, { customerId: c.customerId, text }); return say(`send WhatsApp: "${text.slice(0, 120)}"`); }
        return { status: 'skipped', note: 'No chat to reply on' };
      }
      case 'whatsapp_template': {
        if (!s.templateId) return { status: 'skipped', note: 'No template chosen' };
        const values = s.values.map((v) => fill(v, c));
        if (c.customerId) { if (!dry) await ops('whatsapp', 'mkt_send', tid, as, { kind: 'customer', templateId: s.templateId, customerId: c.customerId, values }); return say(`send the WhatsApp template (${values.join(', ').slice(0, 120)})`); }
        if (c.lead?.phone) { if (!dry) await ops('whatsapp', 'mkt_send', tid, as, { kind: 'lead', templateId: s.templateId, lead: { phone: c.lead.phone, leadId: c.lead.id, leadName: c.lead.name }, values }); return say('send the WhatsApp template to the lead'); }
        return { status: 'skipped', note: 'No customer or lead phone to message' };
      }
      case 'email': {
        const to = (c.customer?.email ?? c.lead?.email ?? null) as string | null;
        if (!to) return { status: 'skipped', note: 'No email address' };
        const subject = fill(s.subject, c); const text = fill(s.text, c);
        if (!dry) await ops('email', 'ticket_send', tid, as, { to, subject, text });
        return say(`email ${to}: "${subject.slice(0, 80)}"`);
      }
      case 'ai_reply': {
        const msg = c.message?.text;
        if (!msg) return { status: 'skipped', note: 'No message to answer' };
        if (dry) return say(s.mode === 'send' ? 'write an AI reply and send it on WhatsApp' : 'write an AI reply draft for your team');
        let text: string;
        try { text = (await ops<{ text: string }>('ai', 'workflow_assist', tid, as, { message: msg, customer: (c.customer?.name ?? null) as string | null, instruction: s.instruction, business: (c.business as string) || null })).text; }
        catch (e) { return { status: 'skipped', note: `AI not available (${errCode(e) || errMsg(e)}): connect an AI key in the AI app` }; }
        if (s.mode === 'send' && c.message?.channel === 'external' && c.message.threadId) { await core.channel.send(tid, { threadId: c.message.threadId, text }, as); return { status: 'ok', note: `Sent AI reply on the chat: "${text.slice(0, 120)}"` }; }
        if (s.mode === 'send' && c.customerId) { await ops('whatsapp', 'send_text', tid, as, { customerId: c.customerId, text }); return { status: 'ok', note: `Sent AI reply: "${text.slice(0, 120)}"` }; }
        await core.notifications.notify(tid, { kind: 'workflow.ai_draft', title: `Reply draft for ${String(c.customer?.name ?? 'a customer').slice(0, 60)}`, body: text.slice(0, 280), link: '/app/x/workflow/runs', perm: 'workflow.manage', groupKey: `wf-draft:${run.id}` }).catch(() => {});
        return { status: 'ok', note: `AI draft: "${text.slice(0, 120)}"` };
      }
      case 'lead_create': {
        const lead = { name: fill(s.name, c).slice(0, 160) || 'New lead', phone: subjectPhone(c), email: (c.customer?.email ?? null) as string | null, message: c.message?.text?.slice(0, 2000) ?? null,
          ...(s.stage ? { stage: s.stage } : {}), ...(s.assignTo ? { assignedUserId: s.assignTo } : {}) };
        if (dry) return say(`make a lead "${lead.name}"`);
        const r = await ops<{ lead: { id: string; number: string }; duplicate: boolean }>('leads', 'wf_lead', tid, as, { action: 'create', lead });
        return { status: 'ok', note: r.duplicate ? `Lead already there (${r.lead.number})` : `Made lead ${r.lead.number}`, effect: r.lead.id, newLead: r.lead.id };
      }
      case 'lead_update': {
        if (!c.leadId) return { status: 'skipped', note: 'This run has no lead' };
        const patch = { ...(s.stage ? { stage: s.stage } : {}), ...(s.assignTo ? { assignedUserId: s.assignTo } : {}) };
        if (!Object.keys(patch).length) return { status: 'skipped', note: 'Nothing to change' };
        if (dry) return say(`change the lead (${Object.entries(patch).map(([k, v]) => `${k}: ${v}`).join(', ')})`);
        await ops('leads', 'wf_lead', tid, as, { action: 'update', leadId: c.leadId, patch });
        return { status: 'ok', note: `Lead changed (${Object.keys(patch).join(', ')})`, effect: c.leadId };
      }
      case 'ticket_create': {
        const title = fill(s.title, c).slice(0, 200) || 'Ticket';
        if (dry) return say(`open a ticket "${title}"`);
        const r = await ops<{ ticket: { id: string; number: string }; existing: boolean }>('helpdesk', 'wf_ticket', tid, as, { title, description: c.message?.text?.slice(0, 4000) ?? null,
          customerId: c.customerId ?? null, customerName: (c.customer?.name ?? c.lead?.name ?? null) as string | null, phone: subjectPhone(c), ref: run.id as string });
        return { status: 'ok', note: r.existing ? `Ticket already open (${r.ticket.number})` : `Opened ticket ${r.ticket.number}`, effect: r.ticket.id };
      }
      case 'bell': {
        const title = fill(s.title, c).slice(0, 120); const body = s.body ? fill(s.body, c).slice(0, 300) : undefined;
        const owner = (c.lead?.assigned_user_id ?? c.customer?.assigned_user_id ?? null) as string | null;
        if (!dry) await core.notifications.notify(tid, { kind: 'workflow.bell', title, ...(body ? { body } : {}), link: '/app/x/workflow/runs', perm: 'workflow.manage',
          ...(s.to === 'owner_of_subject' && owner && c.lead ? { userId: owner, perm: 'leads.read', allPerm: 'workflow.manage' } : {}), groupKey: `wf-bell:${wf.id}:${run.id}` });
        return say(`ring the bell: "${title}"`);
      }
      case 'webhook': {
        let url: string;
        try { url = (await assertPublicUrl(s.url, lookup)).toString(); } catch (e) { return { status: 'skipped', note: errMsg(e) }; }
        if (dry) return say(`send a signed webhook to ${new URL(url).host}`);
        if (!wf.secret_sealed) return { status: 'skipped', note: 'No signing secret' };
        const secret = await core.vault.open(tid, `wf:${wf.id}`, wf.secret_sealed as string);
        const { customer, lead, ...rest } = c;
        const body = JSON.stringify({ id: run.id, workflow: { id: wf.id, name: wf.name }, trigger: c.trigger, created_at: now().toISOString(),
          data: { ...rest, customer: customer ? { id: customer.id, name: customer.name } : null, lead: lead ? { id: lead.id, name: lead.name, stage: lead.stage } : null } });
        const t = Math.floor(now().getTime() / 1000);
        const r = await send(url, { 'content-type': 'application/json', 'user-agent': 'One-Workflow/1', 'x-crm-signature': `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}` }, body, 10_000);
        if (r.status < 200 || r.status >= 300) throw new HttpError(502, 'webhook_failed', `HTTP ${r.status}`);
        return { status: 'ok', note: `Webhook sent (HTTP ${r.status})` };
      }
      case 'delay': return say(`wait ${s.minutes} minutes`);
    }
  };

  // ------------------------------------------------------------------ one run
  const runOne = async (tid: string, store: Store, runId: string, dry = false): Promise<Row | null | undefined> => {
    // take it (nobody else processes the same run)
    const got = await store.records(async ({ rec }) => {
      const r = await rec.get('runs', runId, { forUpdate: true });
      if (!r || !['queued', 'waiting'].includes(r.status as string)) return null;
      if (r.status === 'waiting' && r.resume_at && new Date(r.resume_at as string) > now()) return null;
      await rec.update('runs', { id: runId }, { status: 'running' });
      return { run: r, wf: await rec.get('workflows', r.workflow_id as string) };
    });
    if (!got) return null;
    const { run, wf } = got;
    const log = [...((run.log as LogLine[]) ?? [])];
    const line = (step: number | null, type: string, status: LogLine['status'], note: string) => log.push({ at: now().toISOString(), step, type, status, note });
    const finish = async (status: string, patch: Row = {}) => {
      await store.records(async ({ rec }) => {
        await rec.update('runs', { id: runId }, { status, log, context: ctx, finished_at: ['waiting', 'queued'].includes(status) ? null : now(), ...patch });
        if (wf && status !== 'skipped') await rec.update('workflows', { id: wf.id as string }, { last_run_at: now() });
      });
      return store.records(({ rec }) => rec.get('runs', runId));
    };
    const ctx = (run.context ?? {}) as Ctx;
    if (!wf || (!wf.enabled && !dry)) { line(null, 'check', 'skipped', 'The workflow is switched off or deleted'); return finish('skipped'); }
    const steps = wf.steps as Step[];
    let i = Number(run.next_step ?? 0);
    if (i === 0) {
      // the checks, once, before the first step
      if (Number(run.depth) >= MAX_DEPTH) { line(null, 'loop', 'skipped', `Stopped: workflows started each other ${MAX_DEPTH} levels deep (loop guard)`); return finish('skipped'); }
      try { await enrich(tid, wf, ctx); } catch (e) { line(null, 'context', 'info', `Could not read everything: ${errMsg(e)}`); }
      if (!triggerFits(wf.trigger as Trigger, ctx)) { line(null, 'trigger', 'skipped', 'The trigger\'s option did not match'); return finish(dry ? 'dry' : 'skipped'); }
      if (!allHold((wf.conditions as never) ?? [], ctx)) { line(null, 'conditions', 'skipped', 'The conditions did not hold'); return finish(dry ? 'dry' : 'skipped'); }
      if (!dry) {
        const hourAgo = new Date(now().getTime() - 3600_000);
        const counted = (rs: Row[]) => rs.filter((r) => ['ok', 'running', 'waiting', 'failed'].includes(r.status as string) && r.id !== runId).length;
        const [mine, all] = await store.records(async ({ rec }) => [counted(await rec.find('runs', { workflow_id: wf.id as string, created_at: { gt: hourAgo } })), counted(await rec.find('runs', { created_at: { gt: hourAgo } }))]);
        if (mine >= Number(wf.max_per_hour)) { line(null, 'limit', 'skipped', `This workflow's limit of ${wf.max_per_hour} runs an hour was reached`); return finish('skipped'); }
        if (all >= BUSINESS_PER_HOUR) { line(null, 'limit', 'skipped', `The business's limit of ${BUSINESS_PER_HOUR} workflow runs an hour was reached`); return finish('skipped'); }
        if (Number(wf.cooldown_hours) > 0 && run.subject) {
          const since = new Date(now().getTime() - Number(wf.cooldown_hours) * 3600_000);
          const recent = await store.records(({ rec }) => rec.find('runs', { workflow_id: wf.id as string, subject: run.subject as string, created_at: { gt: since } }));
          if (recent.some((r) => r.id !== runId && ['ok', 'running', 'waiting'].includes(r.status as string))) { line(null, 'cooldown', 'skipped', `Already ran for this customer in the last ${wf.cooldown_hours} hours`); return finish('skipped'); }
        }
      }
      if (usesPayLink(steps) && ctx.invoiceId && !ctx.pay_link) {
        if (dry) ctx.pay_link = '(pay link)';
        else ctx.pay_link = (await ops<{ url: string }>('payments', 'pay_link', tid, wf.created_by as string, { invoiceId: ctx.invoiceId }).catch(() => null))?.url ?? '';
      }
      line(null, 'start', 'info', dry ? 'Dry run: nothing is sent or changed' : 'Conditions hold');
    } else line(null, 'resume', 'info', 'The wait is over');

    for (; i < steps.length; i++) {
      const s = steps[i]!;
      if (s.type === 'delay' && !dry) {
        line(i, s.type, 'ok', `Waiting ${s.minutes} minutes`);
        return finish('waiting', { next_step: i + 1, resume_at: new Date(now().getTime() + s.minutes * 60_000) });
      }
      try {
        const r = await runStep(tid, wf, run, s, ctx, dry);
        line(i, s.type, dry ? 'dry' : r.status, r.note);
        if (r.newLead && !ctx.leadId) ctx.leadId = r.newLead;
        if (r.effect && !dry) await store.records(({ rec }) => rec.insert('effects', { id: uuidv7(), entity_id: r.effect!, depth: Number(run.depth) + 1, created_at: now() }));
      } catch (e) {
        const code = errCode(e);
        line(i, s.type, 'failed', `${errMsg(e)}${code ? ` (${code})` : ''}`);
        if (code === 'user_inactive' || code === 'unknown_user') {
          await store.records(({ rec }) => rec.update('workflows', { id: wf.id as string }, { enabled: false, updated_at: now() }));
          line(null, 'check', 'info', 'Switched off: the person who made it can no longer act');
        }
        return finish('failed');
      }
    }
    return finish(dry ? 'dry' : 'ok', { next_step: steps.length, resume_at: null });
  };

  /** Queued runs and waits that are over. */
  const processDue = async (tid: string, store: Store) => {
    const due = await store.records(async ({ rec }) => [
      ...(await rec.find('runs', { status: 'queued' }, { orderBy: [['created_at', 'asc']], limit: 50 })),
      ...(await rec.find('runs', { status: 'waiting', resume_at: { lte: now() } }, { orderBy: [['resume_at', 'asc']], limit: 50 }))
    ]);
    let n = 0;
    for (const r of due) if (await runOne(tid, store, r.id as string)) n++;
    return n;
  };

  /** Core's worker, every minute: schedules and invoices coming due, then the runs. */
  const tick = async (tid: string, store: Store) => {
    const ws = await workspace(tid);
    const wfs = (await store.records(({ rec }) => rec.find('workflows', { enabled: true }))).filter((w) => ['schedule', 'invoice.due'].includes((w.trigger as Trigger).type));
    let started = 0;
    for (const wf of wfs) {
      const t = wf.trigger as Trigger;
      const slot = dueSlot(t, now(), ws.tz, (wf.last_fired as string) ?? null);
      if (!slot) continue;
      await store.records(({ rec }) => rec.update('workflows', { id: wf.id as string }, { last_fired: slot }));
      if (t.type === 'schedule') {
        if (await store.records(({ rec }) => queue(rec, tid, wf, `slot:${slot}`, { trigger: 'schedule' }, null, null))) started++;
        continue;
      }
      if (t.type !== 'invoice.due') continue;
      const dueDate = addDays(slot.slice(0, 10), -t.offsetDays);
      const list = await ops<{ data: Record<string, unknown>[] }>('inventory', 'list_invoices', tid, wf.created_by as string, { status: 'unpaid', limit: 100 }).catch(() => ({ data: [] }));
      for (const inv of list.data.filter((x) => String(x.due_date ?? '').slice(0, 10) === dueDate)) {
        const ctx: Ctx = { trigger: 'invoice.due', invoiceId: String(inv.id), customerId: (inv.customer_id as string) ?? null, amount: Number(inv.due ?? inv.total ?? 0),
          invoice: { number: String(inv.invoice_no ?? ''), total: String(inv.total ?? ''), due: String(inv.due ?? ''), dueDate } };
        if (await store.records(({ rec }) => queue(rec, tid, wf, `due:${inv.id}:${t.offsetDays}`, ctx, (inv.customer_id as string) ?? String(inv.id), String(inv.id)))) started++;
      }
    }
    const ran = await processDue(tid, store);
    // tidy: logs older than 30 days, loop-guard marks older than a day
    await store.records(async ({ rec }) => {
      await rec.delete('runs', { created_at: { lt: new Date(now().getTime() - LOG_DAYS * 86400_000) }, status: { in: ['ok', 'skipped', 'failed', 'dry'] } });
      await rec.delete('effects', { created_at: { lt: new Date(now().getTime() - 86400_000) } });
    });
    return { started, ran };
  };

  // ------------------------------------------------------------------ routes
  const guard = (req: FastifyRequest) => { requirePerm(req.ctx, 'workflow.manage'); if (!req.ctx.userId) throw new HttpError(403, 'forbidden', 'A person must ask'); return req.ctx.userId; };
  const need = async (rec: Records, id: string) => { const w = await rec.get('workflows', id, { forUpdate: true }); if (!w) throw new HttpError(404, 'not_found', 'Workflow not found'); return w; };
  const bad = (m: string) => new HttpError(400, 'bad_request', m);
  const checkWebhooks = async (steps: Step[]) => { for (const s of steps) if (s.type === 'webhook') { try { await assertPublicUrl(s.url, lookup); } catch (e) { throw bad(errMsg(e)); } } };

  const save = async (req: FastifyRequest, b: z.infer<typeof workflowBody>, id: string | null, recipe: string | null) => {
    const by = guard(req);
    if (b.enabled && missing(b.steps)) throw bad(missing(b.steps)!);
    await checkWebhooks(b.steps);
    const store = await req.store();
    const t = now();
    const wid = id ?? uuidv7();
    let secret: string | null = null; let sealed: string | null | undefined;
    const old = id ? await store.records(({ rec }) => need(rec, id)) : null;
    if (hasWebhook(b.steps) && !old?.secret_sealed) { secret = `wfsec_${randomBytes(24).toString('hex')}`; sealed = await core.vault.seal(req.ctx.tenantId, `wf:${wid}`, secret); }
    const row = await store.records(async ({ rec }) => {
      // whoever saves it last is who it runs as (their rights, never more)
      const fields = { name: b.name, enabled: b.enabled, trigger: b.trigger, conditions: b.conditions, steps: b.steps, cooldown_hours: b.cooldownHours, max_per_hour: b.maxPerHour,
        created_by: by, updated_at: t, ...(sealed ? { secret_sealed: sealed } : {}) };
      if (old) await rec.update('workflows', { id: wid }, fields);
      else {
        if ((await rec.count('workflows')) >= MAX_WORKFLOWS) throw bad(`At most ${MAX_WORKFLOWS} workflows`);
        await rec.insert('workflows', { id: wid, ...fields, recipe, secret_sealed: sealed ?? null, last_run_at: null, last_fired: null, created_at: t });
      }
      return (await rec.get('workflows', wid))!;
    });
    return { ...pick(row), ...(secret ? { webhookSecret: secret, secretNote: 'Copy the webhook signing secret now: it is shown only once.' } : {}) };
  };

  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores, logger: o.logger, uiDir: new URL('../ui', import.meta.url).pathname,
    recordEvents: Object.fromEntries(CONSUMES.map((t) => [t, onEvent])),
    api: {
      tick: async (req) => { if (req.ctx.caller !== 'core') throw new HttpError(403, 'forbidden', 'Only the platform asks for this.'); return tick(req.ctx.tenantId, await req.store()); },
      count: async (req) => (await req.store()).records(async ({ rec }) => ({ workflows: await rec.count('workflows', { enabled: true }) }))
    },
    routes: (app) => {
      app.get('/recipes', async (req) => { guard(req); return { data: RECIPES.map((r) => ({ key: r.key, title: r.title, why: r.why, body: r.body })) }; });
      app.post('/recipes/:key', async (req, reply) => {
        const r = RECIPES.find((x) => x.key === (req.params as { key: string }).key);
        if (!r) throw new HttpError(404, 'not_found', 'Recipe not found');
        const b = workflowBody.parse({ ...r.body, enabled: r.body.enabled && !missing(r.body.steps) });
        return reply.code(201).send(await save(req, b, null, r.key));
      });
      app.get('/workflows', async (req) => { guard(req); return { data: (await (await req.store()).records(({ rec }) => rec.find('workflows', {}, { orderBy: [['created_at', 'desc']] }))).map(pick) }; });
      app.get('/workflows/:id', async (req) => { guard(req); const { id } = z.object({ id: uuid }).parse(req.params); return pick(await (await req.store()).records(({ rec }) => need(rec, id))); });
      app.post('/workflows', async (req, reply) => reply.code(201).send(await save(req, workflowBody.parse(req.body), null, null)));
      app.put('/workflows/:id', async (req) => { const { id } = z.object({ id: uuid }).parse(req.params); return save(req, workflowBody.parse(req.body), id, null); });
      app.patch('/workflows/:id', async (req) => {
        const by = guard(req);
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ enabled: z.boolean() }).strict().parse(req.body);
        return pick(await (await req.store()).records(async ({ rec }) => {
          const w = await need(rec, id);
          if (b.enabled && missing(w.steps as Step[])) throw bad(missing(w.steps as Step[])!);
          await rec.update('workflows', { id }, { enabled: b.enabled, created_by: by, updated_at: now() });
          return (await rec.get('workflows', id))!;
        }));
      });
      app.delete('/workflows/:id', async (req, reply) => {
        guard(req);
        const { id } = z.object({ id: uuid }).parse(req.params);
        await (await req.store()).records(async ({ rec }) => { await need(rec, id); await rec.delete('runs', { workflow_id: id }); await rec.delete('workflows', { id }); });
        return reply.code(204).send();
      });
      // "what would happen": the checks and every step, filled in, without sending or changing anything
      app.post('/workflows/:id/dry-run', async (req) => {
        guard(req);
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ sample: z.record(z.unknown()).default({}) }).parse(req.body ?? {});
        const store = await req.store();
        const wf = await store.records(({ rec }) => need(rec, id));
        const t = wf.trigger as Trigger;
        const ctx: Ctx = { trigger: t.type, ...(b.sample as object) } as Ctx;
        const runId = uuidv7();
        await store.records(({ rec }) => rec.insert('runs', { id: runId, workflow_id: id, trigger_type: t.type, event_id: `dry:${runId}`, subject: (ctx.customerId as string) ?? null, status: 'queued',
          depth: 0, next_step: 0, resume_at: null, context: ctx, log: [], created_at: now(), finished_at: null }));
        const r = await runOne(req.ctx.tenantId, store, runId, true);
        return { status: r?.status, log: r?.log };
      });
      app.get('/runs', async (req) => {
        guard(req);
        const q = z.object({ workflowId: uuid.optional(), status: z.string().max(10).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
        const rows = await (await req.store()).records(({ rec }) => rec.find('runs', { ...(q.workflowId ? { workflow_id: q.workflowId } : {}), ...(q.status ? { status: q.status } : {}) }, { orderBy: [['created_at', 'desc'], ['id', 'desc']], limit: q.limit }));
        return { data: rows.map((r) => ({ id: r.id, workflow_id: r.workflow_id, trigger_type: r.trigger_type, subject: r.subject, status: r.status, depth: r.depth, log: r.log, created_at: r.created_at, finished_at: r.finished_at, resume_at: r.resume_at })) };
      });
      // pick lists for the builder (the maker's own view: templates they may use)
      app.get('/options', async (req) => {
        const by = guard(req);
        const tpl = await ops<{ data?: unknown[]; templates?: unknown[] }>('whatsapp', 'mkt_templates', req.ctx.tenantId, by, {}).catch(() => null);
        return { templates: tpl?.data ?? tpl?.templates ?? [] };
      });
    }
  });
}
