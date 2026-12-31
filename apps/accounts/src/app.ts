import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, StoreManager, createAppServer, uuidv7, type CoreClient, type KeyInput, type Records, type Row, type StoreManagerOptions, type StoreResolver } from '@crm/app-sdk';
import { manifest } from './manifest.js';
import { schema } from './schema.js';
import {
  DAY, VOUCHER_TYPES, abs, arr, audit, bad, can, dayIn, ensureChart, freeName, fyOf, groupMap, isOwnerOrAdmin, loadVoucher, need, notFound, obj, paise,
  postVoucher, reverseVoucher, rs, saveSettings, settings, type Ctx, type EntryIn
} from './books.js';
import { applyInvoice, applyPayment, docOfEvent, logEvent, type InvDoc, type Outcome, type PayDoc } from './inventory.js';
import { billBody, createBill, creditorAgeing, payVendor, paymentBody, reverseBill, reversePayment, saveVendor, vendorBody } from './purchases.js';
import { balanceSheet, dayBook, debtorAgeing, inventoryTotalsInBooks, ledgerStatement, openingDifference, profitLoss, trialBalance } from './reports.js';
import { GSTR1_HEADS, csv, gstr1, gstr1Workbook, gstr3b, workbook } from './gst.js';
import { tallyExport } from './tally.js';

export function buildStores(resolver: StoreResolver, maxStores?: number, more: Partial<StoreManagerOptions> = {}): StoreManager {
  return new StoreManager({ manifest, schema, resolver, migrationsDir: '/nonexistent', maxStores, ...more });
}

export interface AccountsAppOptions { corePublicKey: KeyInput; stores: StoreManager; core: CoreClient; now?: () => Date; logger?: boolean }
type Store = Awaited<ReturnType<FastifyRequest['store']>>;
const day = z.string().regex(DAY);
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const money = z.union([z.string().regex(/^\d+(\.\d{1,2})?$/), z.number().nonnegative()]);
const WS_TTL_MS = 60_000;
const PAGE = 200;

/**
 * Accounts (N3). People reach the routes through core's gateway (their permissions signed in). Inventory's events
 * (invoice.created, invoice.credit_note_created, invoice.irn_cancelled, payment.received) are delivered here; the full
 * document is read through Inventory's `accounts_docs` operation and posted once. A document that cannot be read or
 * posted stays in the event log as failed (Retry), and the owner's Accounts people get one bell a day.
 */
export function buildAccountsApp(o: AccountsAppOptions) {
  const { core, stores } = o;
  const now = o.now ?? (() => new Date());

  const wsCache = new Map<string, { at: number; w: { stateCode: string | null; gstin: string | null; timezone: string; name: string } }>();
  const wsOf = async (tid: string) => {
    const hit = wsCache.get(tid);
    if (hit && Date.now() - hit.at < WS_TTL_MS) return hit.w;
    const r = await core.workspace.get(tid).catch(() => null);
    const w = { stateCode: r?.stateCode ?? (r?.gstin ? r.gstin.slice(0, 2) : null), gstin: r?.gstin ?? null, timezone: r?.timezone ?? 'Asia/Kolkata', name: r?.displayName ?? r?.legalName ?? '' };
    wsCache.set(tid, { at: Date.now(), w });
    return w;
  };
  const today = async (tid: string) => dayIn((await wsOf(tid)).timezone, now());

  const ctxOf = (req: FastifyRequest): Ctx => ({ userId: req.ctx.userId ?? null, perms: req.ctx.perms ?? [], roles: req.ctx.roles ?? [] });
  const person = (req: FastifyRequest, perm?: string) => {
    if (!req.ctx.userId) throw new HttpError(403, 'forbidden', 'A person must ask');
    const c = ctxOf(req); if (perm) need(c, perm); return c;
  };
  const tx = async <T>(req: FastifyRequest, fn: (rec: Records) => Promise<T>) => (await req.store()).records(async ({ rec }) => { await ensureChart(rec); return fn(rec); });

  // ------------------------------------------------------------ reading Inventory (read only)
  const fetchDocs = async (tid: string, body: Record<string, unknown>) =>
    core.call<{ data: unknown[]; total: number }>('inventory', '/accounts_docs', { tenantId: tid, method: 'POST', body });
  const errText = (e: unknown) => {
    const code = (e as { code?: string }).code, st = (e as { status?: number }).status, m = e instanceof Error ? e.message : String(e);
    if (code === 'app_not_subscribed' || (st === 404 && /No such app|has no operation/.test(m))) return 'The Inventory app is not added (or too old for Accounts)';
    return m.slice(0, 300);
  };
  const apply = (rec: Records, kind: 'invoice' | 'payment', d: unknown, by: string | null) => (kind === 'invoice' ? applyInvoice(rec, d as InvDoc, by) : applyPayment(rec, d as PayDoc, by));
  const tellFailed = async (tid: string, why: string) => {
    await core.notifications.notify(tid, { kind: 'accounts_failed', title: 'Accounts: an Inventory document was not posted', body: why.slice(0, 140), link: '/app/x/accounts/checks', perm: 'accounts.read', allPerm: 'accounts.post', groupKey: 'accounts-failed' }).catch(() => {});
  };

  /** One event: read the document, post it (or reverse it). Failures are logged, never thrown (the event is not redelivered; Retry is in the app). */
  const onEvent = async (rec: Records, tid: string, e: { eventId: string; type: string; payload: unknown }) => {
    await ensureChart(rec);
    const p = obj(e.payload);
    const doc = docOfEvent(e.type, p);
    const sourceRef = doc ? `${doc.kind === 'payment' ? 'pay' : 'inv'}:${doc.id}` : null;
    if (!doc) { await logEvent(rec, { eventId: e.eventId, type: e.type, sourceRef, payload: p }, { status: 'skipped', reason: 'no document id in the event' }); return; }
    if (!(await settings(rec)).booksStart) { await logEvent(rec, { eventId: e.eventId, type: e.type, sourceRef, payload: p }, { status: 'waiting', reason: 'Accounts is not set up yet' }); return; }
    let got: unknown;
    try {
      const r = await fetchDocs(tid, { kind: doc.kind, ids: [doc.id] });
      got = r.data[0];
      if (!got) throw new Error('Inventory does not have this document');
    } catch (err) {
      await logEvent(rec, { eventId: e.eventId, type: e.type, sourceRef, payload: p }, { status: 'failed', error: errText(err) });
      await tellFailed(tid, errText(err));
      return;
    }
    try {
      const out = await apply(rec, doc.kind, got, null);
      await logEvent(rec, { eventId: e.eventId, type: e.type, sourceRef, payload: p }, out);
    } catch (err) {
      await logEvent(rec, { eventId: e.eventId, type: e.type, sourceRef, payload: p }, { status: 'failed', error: errText(err) });
      await tellFailed(tid, errText(err));
    }
  };

  /** Retry one logged event (failed / waiting): read the document again and post it. */
  const retry = async (tid: string, store: Store, eventId: string, by: string | null) => {
    const row = await store.records(({ rec }) => rec.get('event_log', eventId));
    if (!row) throw notFound('Event');
    if (!['failed', 'waiting'].includes(row.status as string)) return { eventId, status: row.status as string };
    const ref = String(row.source_ref ?? '');
    const kind = ref.startsWith('pay:') ? 'payment' : 'invoice';
    const id = ref.slice(4);
    if (!id) throw bad('This event names no document');
    let d: unknown;
    try { d = (await fetchDocs(tid, { kind, ids: [id] })).data[0]; if (!d) throw new Error('Inventory does not have this document'); }
    catch (err) { await store.records(({ rec }) => logEvent(rec, { eventId, type: row.type as string, sourceRef: ref, payload: row.payload }, { status: 'failed', error: errText(err) })); return { eventId, status: 'failed', error: errText(err) }; }
    try {
      const out = await store.records(async ({ rec }) => { await ensureChart(rec); const r = await apply(rec, kind, d, by); await logEvent(rec, { eventId, type: row.type as string, sourceRef: ref, payload: row.payload }, r); return r; });
      return { eventId, ...out };
    } catch (err) {
      await store.records(({ rec }) => logEvent(rec, { eventId, type: row.type as string, sourceRef: ref, payload: row.payload }, { status: 'failed', error: errText(err) }));
      return { eventId, status: 'failed', error: errText(err) };
    }
  };

  /** "Rebuild from Inventory": every invoice / credit note / payment in the range is posted if missing, reversed if it became void / IRN-cancelled; nothing is posted twice. */
  const rebuild = async (tid: string, store: Store, from: string, to: string, by: string | null) => {
    const out = { posted: 0, reversed: 0, duplicate: 0, skipped: 0, failed: 0, errors: [] as string[] };
    for (const kind of ['invoice', 'payment'] as const) {
      for (let offset = 0; ; offset += PAGE) {
        let page: { data: unknown[]; total: number };
        try { page = await fetchDocs(tid, { kind, from, to, offset, limit: PAGE }); }
        catch (err) { out.failed++; out.errors.push(errText(err)); return out; }
        for (const d of page.data) {
          try {
            const r: Outcome = await store.records(async ({ rec }) => { await ensureChart(rec); return apply(rec, kind, d, by); });
            if (r.status === 'posted') out.posted++; else if (r.status === 'reversed') out.reversed++; else if (r.status === 'duplicate') out.duplicate++; else out.skipped++;
          } catch (err) { out.failed++; if (out.errors.length < 20) out.errors.push(`${(d as { number?: string; id: string }).number ?? (d as { id: string }).id}: ${errText(err)}`); }
        }
        if (page.data.length < PAGE || offset + PAGE >= page.total) break;
      }
    }
    // events that waited for the setup or failed earlier and are now in the books
    await store.records(async ({ rec }) => {
      for (const ev of await rec.find('event_log', { status: { in: ['waiting', 'failed'] } })) {
        const sp = ev.source_ref ? await rec.get('source_posts', ev.source_ref as string) : null;
        if (sp) await rec.update('event_log', { event_id: ev.event_id as string }, { status: sp.status === 'skipped' ? 'skipped' : 'posted', voucher_id: (sp.voucher_id as string) ?? null, error: null, updated_at: now() });
      }
      await audit(rec, 'rebuild', null, by ? { userId: by, perms: [], roles: [] } : null, { from, to, ...out, errors: out.errors.length });
    });
    return out;
  };

  // ------------------------------------------------------------ downloads
  const send = (reply: FastifyReply, type: string, name: string, body: string) =>
    reply.type(type).header('content-disposition', `attachment; filename="${name.replace(/[^A-Za-z0-9._-]/g, '_')}"`).send(body);
  const logExport = (rec: Records, c: Ctx, kind: string, x: { period?: string | null; from?: string | null; to?: string | null; counts?: unknown }) => Promise.all([
    rec.insert('exports', { id: uuidv7(), kind, period: x.period ?? null, from_date: x.from ?? null, to_date: x.to ?? null, counts: (x.counts ?? null) as Row[string], by_user: c.userId, at: now() }),
    audit(rec, 'export', kind, c, x)]);
  const range = async (req: FastifyRequest) => {
    const q = z.object({ from: day.optional(), to: day.optional() }).passthrough().parse(req.query);
    const t = await today(req.ctx.tenantId);
    const fy = fyOf(q.to ?? t);
    return { from: q.from ?? fy.from, to: q.to ?? t };
  };

  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores, logger: o.logger, uiDir: new URL('../ui', import.meta.url).pathname,
    recordEvents: {
      'invoice.created': async (t, e) => onEvent(t.rec, t.tenantId, e),
      'invoice.credit_note_created': async (t, e) => onEvent(t.rec, t.tenantId, e),
      'invoice.irn_cancelled': async (t, e) => onEvent(t.rec, t.tenantId, e),
      'payment.received': async (t, e) => onEvent(t.rec, t.tenantId, e)
    },
    api: {
      // money in the books today (for core / the AI operator later): cash + bank, receivables, payables, this year's profit
      summary: async (req) => {
        const t = await today(req.ctx.tenantId);
        const fy = fyOf(t);
        return (await req.store()).records(async ({ rec }) => {
          await ensureChart(rec);
          const tb = await trialBalance(rec, fy.from, t);
          const groups = await groupMap(rec);
          const sumOf = (g: string) => tb.rows.filter((r) => r.groupId === g || groups.get(r.groupId)?.parent === g).reduce((a, r) => a + paise(r.dr) - paise(r.cr), 0n);
          const pl = await profitLoss(rec, fy.from, t);
          return { asOf: t, cashBank: rs(sumOf('cash_in_hand') + sumOf('bank_accounts')), receivables: rs(sumOf('sundry_debtors')), payables: rs(-sumOf('sundry_creditors')), profitThisYear: pl.netProfit, setUp: !!(await settings(rec)).booksStart };
        });
      }
    },
    routes: (app) => {
      // ---------------------------------------------------- what the screens need
      app.get('/meta', async (req) => {
        const c = person(req, 'accounts.read');
        const t = await today(req.ctx.tenantId);
        const ws = await wsOf(req.ctx.tenantId);
        return tx(req, async (rec) => {
          const s = await settings(rec);
          const groups = [...(await groupMap(rec)).values()];
          const ledgers = (await rec.find('ledgers', {}, { orderBy: [['name', 'asc']] })).map((l) => ({ id: l.id, name: l.name, groupId: l.group_id, partyType: l.party_type ?? null, seeded: l.seeded === true || l.seeded === 'true', gstin: l.gstin ?? null }));
          const all = c.perms.includes('*');
          return { settings: s, today: t, fy: fyOf(t), business: { stateCode: ws.stateCode, gstin: ws.gstin, name: ws.name }, groups, ledgers,
            cashBank: ledgers.filter((l) => l.groupId === 'cash_in_hand' || l.groupId === 'bank_accounts'),
            failedEvents: await rec.count('event_log', { status: 'failed' }), waitingEvents: await rec.count('event_log', { status: 'waiting' }),
            voucherTypes: VOUCHER_TYPES,
            me: { id: c.userId, canPost: all || can(c, 'accounts.post'), canPay: all || can(c, 'accounts.pay'), canSettings: all || can(c, 'accounts.settings'), canExport: all || can(c, 'accounts.export'), canUnlock: isOwnerOrAdmin(c) } };
        });
      });

      // ---------------------------------------------------- setup: books start date (then "Rebuild" back-fills from it)
      app.post('/setup', async (req) => {
        const c = person(req, 'accounts.settings');
        const b = z.object({ booksStart: day, businessState: z.string().regex(/^\d{2}$/).nullable().optional() }).strict().parse(req.body);
        return tx(req, async (rec) => {
          const s = await settings(rec);
          if (s.booksStart && s.booksStart !== b.booksStart && (await rec.count('vouchers'))) throw new HttpError(409, 'books_started', 'Vouchers are posted already; the books start date cannot change now');
          const next = await saveSettings(rec, { booksStart: b.booksStart, ...(b.businessState !== undefined ? { businessState: b.businessState } : {}) });
          await audit(rec, 'setup', null, c, { booksStart: b.booksStart });
          return next;
        });
      });
      app.put('/settings', async (req) => {
        const c = person(req, 'accounts.settings');
        const b = z.object({ receiptLedgers: z.record(z.string().max(30), z.string().max(60)).optional(), b2clLimit: z.number().int().min(0).max(100_000_000).optional(),
          includeSalesInTally: z.boolean().optional(), businessState: z.string().regex(/^\d{2}$/).nullable().optional() }).strict().parse(req.body);
        return tx(req, async (rec) => {
          for (const l of Object.values(b.receiptLedgers ?? {})) { const x = await rec.get('ledgers', l); if (!x || (x.group_id !== 'cash_in_hand' && x.group_id !== 'bank_accounts')) throw bad('Receipts go to a cash or bank ledger'); }
          const cur = await settings(rec);
          const next = await saveSettings(rec, { ...b, ...(b.receiptLedgers ? { receiptLedgers: { ...cur.receiptLedgers, ...b.receiptLedgers } } : {}) });
          await audit(rec, 'settings', null, c, b);
          return next;
        });
      });

      // ---------------------------------------------------- chart of accounts
      app.post('/groups', async (req, reply) => {
        const c = person(req, 'accounts.settings');
        const b = z.object({ name: z.string().trim().min(1).max(100), parentId: z.string().max(60) }).strict().parse(req.body);
        return tx(req, async (rec) => {
          const parent = await rec.get('groups', b.parentId);
          if (!parent) throw bad('Choose the group it goes under');
          const id = uuidv7();
          await rec.insert('groups', { id, name: b.name, parent_id: b.parentId, nature: parent.nature as string, direct: parent.direct === true || parent.direct === 'true', seeded: false, position: 100 + (await rec.count('groups')), created_at: now() });
          await audit(rec, 'group.added', id, c, b);
          return reply.code(201).send({ id });
        });
      });
      app.patch('/groups/:id', async (req) => {
        const c = person(req, 'accounts.settings');
        const { id } = z.object({ id: z.string().max(60) }).parse(req.params);
        const b = z.object({ name: z.string().trim().min(1).max(100) }).strict().parse(req.body);
        return tx(req, async (rec) => { if (!(await rec.get('groups', id))) throw notFound('Group'); await rec.update('groups', { id }, { name: b.name }); await audit(rec, 'group.renamed', id, c, b); return { id, name: b.name }; });
      });
      app.delete('/groups/:id', async (req) => {
        const c = person(req, 'accounts.settings');
        const { id } = z.object({ id: z.string().max(60) }).parse(req.params);
        return tx(req, async (rec) => {
          const g = await rec.get('groups', id);
          if (!g) throw notFound('Group');
          if (g.seeded === true || g.seeded === 'true') throw new HttpError(409, 'seeded', 'Groups of the standard chart cannot be deleted, only renamed');
          if (await rec.count('ledgers', { group_id: id }) || await rec.count('groups', { parent_id: id })) throw new HttpError(409, 'in_use', 'Move its ledgers and sub-groups out first');
          await rec.delete('groups', { id }); await audit(rec, 'group.deleted', id, c);
          return { ok: true };
        });
      });
      app.get('/ledgers', async (req) => {
        person(req, 'accounts.read');
        const t = await today(req.ctx.tenantId);
        return tx(req, async (rec) => {
          const tb = await trialBalance(rec, fyOf(t).from, t);
          const bal = new Map(tb.rows.map((r) => [r.ledgerId, paise(r.dr) - paise(r.cr)]));
          const banks = new Map((await rec.find('bank_accounts', {})).map((b) => [b.ledger_id as string, b]));
          return { data: (await rec.find('ledgers', {}, { orderBy: [['name', 'asc']] })).map((l) => ({ id: l.id, name: l.name, groupId: l.group_id, partyType: l.party_type ?? null, partyId: l.party_id ?? null,
            gstin: l.gstin ?? null, stateCode: l.state_code ?? null, opening: rs(paise(l.opening ?? '0')), seeded: l.seeded === true || l.seeded === 'true', balance: rs(bal.get(l.id as string) ?? 0n), bank: banks.get(l.id as string) ?? null })) };
        });
      });
      const ledgerBody = z.object({ name: z.string().trim().min(1).max(120), groupId: z.string().max(60), gstin: z.string().trim().toUpperCase().regex(/^\d{2}[A-Z0-9]{13}$/).nullable().optional(),
        stateCode: z.string().regex(/^\d{2}$/).nullable().optional(), bank: z.object({ bankName: z.string().max(100).optional(), accountNo: z.string().max(40).optional(), ifsc: z.string().max(20).optional() }).nullable().optional() }).strict();
      const saveBank = async (rec: Records, id: string, groupId: string, bank: z.infer<typeof ledgerBody>['bank']) => {
        if (groupId !== 'bank_accounts' || !bank) return;
        // only the last 4 digits of the account number are kept
        const row = { bank_name: bank.bankName ?? null, account_no: bank.accountNo ? bank.accountNo.replace(/\s/g, '').slice(-4) : null, ifsc: bank.ifsc ?? null, updated_at: now() };
        if (await rec.get('bank_accounts', id)) await rec.update('bank_accounts', { ledger_id: id }, row); else await rec.insert('bank_accounts', { ledger_id: id, ...row });
      };
      app.post('/ledgers', async (req, reply) => {
        const c = person(req, 'accounts.settings');
        const b = ledgerBody.parse(req.body);
        return tx(req, async (rec) => {
          if (!(await rec.get('groups', b.groupId))) throw bad('Choose the group');
          if (['sundry_debtors', 'sundry_creditors'].includes(b.groupId)) throw bad('Customers get their ledgers by themselves; add vendors under Vendors');
          const name = await freeName(rec, b.name);
          if (name !== b.name.replace(/\s+/g, ' ').trim()) throw new HttpError(409, 'name_taken', `A ledger "${b.name}" exists already`);
          const id = uuidv7();
          await rec.insert('ledgers', { id, name, group_id: b.groupId, party_type: null, party_id: null, gstin: b.gstin ?? null, state_code: b.stateCode ?? null, opening: '0.00', opening_bills: null, seeded: false, active: true, created_at: now() });
          await saveBank(rec, id, b.groupId, b.bank);
          await audit(rec, 'ledger.added', id, c, { name, groupId: b.groupId });
          return reply.code(201).send({ id, name });
        });
      });
      app.patch('/ledgers/:id', async (req) => {
        const c = person(req, 'accounts.settings');
        const { id } = z.object({ id: z.string().max(60) }).parse(req.params);
        const b = ledgerBody.partial().strict().parse(req.body);
        return tx(req, async (rec) => {
          const l = await rec.get('ledgers', id);
          if (!l) throw notFound('Ledger');
          const patch: Row = {};
          if (b.name) { const name = await freeName(rec, b.name, id); if (name.toLowerCase() !== b.name.replace(/\s+/g, ' ').trim().toLowerCase()) throw new HttpError(409, 'name_taken', `A ledger "${b.name}" exists already`); patch.name = name; }
          if (b.groupId && b.groupId !== l.group_id) {
            if (l.seeded === true || l.seeded === 'true' || l.party_type) throw new HttpError(409, 'seeded', 'This ledger stays in its group');
            if (!(await rec.get('groups', b.groupId))) throw bad('Choose the group');
            patch.group_id = b.groupId;
          }
          if (b.gstin !== undefined) patch.gstin = b.gstin; if (b.stateCode !== undefined) patch.state_code = b.stateCode;
          if (Object.keys(patch).length) await rec.update('ledgers', { id }, patch);
          await saveBank(rec, id, (patch.group_id as string) ?? (l.group_id as string), b.bank);
          await audit(rec, 'ledger.changed', id, c, b);
          return { id, ...patch };
        });
      });
      app.delete('/ledgers/:id', async (req) => {
        const c = person(req, 'accounts.settings');
        const { id } = z.object({ id: z.string().max(60) }).parse(req.params);
        return tx(req, async (rec) => {
          const l = await rec.get('ledgers', id);
          if (!l) throw notFound('Ledger');
          if (l.seeded === true || l.seeded === 'true' || l.party_type) throw new HttpError(409, 'seeded', 'This ledger cannot be deleted');
          if (await rec.count('entries', { ledger_id: id }) || paise(l.opening ?? '0') !== 0n) throw new HttpError(409, 'in_use', 'The ledger has entries or an opening balance');
          await rec.delete('ledgers', { id }); await rec.delete('bank_accounts', { ledger_id: id }); await audit(rec, 'ledger.deleted', id, c, { name: l.name });
          return { ok: true };
        });
      });

      // ---------------------------------------------------- opening balances (must balance; the difference is shown until fixed)
      app.get('/openings', async (req) => {
        person(req, 'accounts.read');
        return tx(req, async (rec) => ({ booksStart: (await settings(rec)).booksStart, difference: rs(await openingDifference(rec)),
          data: (await rec.find('ledgers', {}, { orderBy: [['name', 'asc']] })).map((l) => ({ ledgerId: l.id, ledger: l.name, groupId: l.group_id, opening: rs(paise(l.opening ?? '0')), bills: arr(l.opening_bills) })) }));
      });
      app.put('/openings', async (req) => {
        const c = person(req, 'accounts.settings');
        const b = z.object({ rows: z.array(z.object({ ledgerId: z.string().max(60), dr: money.default(0), cr: money.default(0),
          bills: z.array(z.object({ ref: z.string().trim().min(1).max(60), date: day, amount: z.string().regex(/^-?\d+(\.\d{1,2})?$/) })).max(500).optional() }).strict()).max(2000) }).strict().parse(req.body);
        return tx(req, async (rec) => {
          const s = await settings(rec);
          if (!s.booksStart) throw new HttpError(409, 'not_set_up', 'Choose the books start date first');
          if (s.lockedUntil && s.lockedUntil >= s.booksStart) throw new HttpError(409, 'period_locked', 'The opening period is locked; unlock first');
          for (const r of b.rows) {
            const l = await rec.get('ledgers', r.ledgerId);
            if (!l) throw bad(`Ledger ${r.ledgerId} does not exist`);
            const v = paise(r.dr) - paise(r.cr);
            if (r.bills && !l.party_type) throw bad('Open bills are only for customers and vendors');
            await rec.update('ledgers', { id: r.ledgerId }, { opening: rs(v), ...(r.bills ? { opening_bills: r.bills as unknown as Row[string] } : {}) });
          }
          const diff = await openingDifference(rec);
          await audit(rec, 'openings', null, c, { rows: b.rows.length, difference: rs(diff) });
          return { difference: rs(diff), balanced: diff === 0n };
        });
      });

      // ---------------------------------------------------- vouchers: day book, manual journal / contra, reversal, notes
      app.get('/vouchers', async (req) => {
        person(req, 'accounts.read');
        const r = await range(req);
        const { type } = z.object({ type: z.string().max(20).optional() }).passthrough().parse(req.query);
        return tx(req, async (rec) => ({ ...r, data: await dayBook(rec, r.from, r.to, type) }));
      });
      app.get('/vouchers/:id', async (req) => {
        person(req, 'accounts.read');
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        return tx(req, async (rec) => { const v = await loadVoucher(rec, id); if (!v) throw notFound('Voucher'); return v; });
      });
      app.post('/vouchers', async (req, reply) => {
        const c = person(req, 'accounts.post');
        const b = z.object({ type: z.enum(['journal', 'contra']), date: day, narration: z.string().max(500).nullable().optional(),
          lines: z.array(z.object({ ledgerId: z.string().max(60), dr: money.default(0), cr: money.default(0), billRef: z.string().max(60).nullable().optional() }).strict()).min(2).max(100) }).strict().parse(req.body);
        return tx(req, async (rec) => {
          const entries: EntryIn[] = b.lines.map((l) => ({ ledgerId: l.ledgerId, amount: paise(l.dr) - paise(l.cr), billRef: l.billRef ?? null }));
          if (b.lines.some((l) => paise(l.dr) && paise(l.cr))) throw bad('A line is either debit or credit');
          if (b.type === 'contra') for (const e of entries) { const l = await rec.get('ledgers', e.ledgerId); if (!l || (l.group_id !== 'cash_in_hand' && l.group_id !== 'bank_accounts')) throw bad('A contra is only between cash and bank ledgers'); }
          const v = await postVoucher(rec, { type: b.type, date: b.date, narration: b.narration ?? null, entries, createdBy: c.userId });
          await audit(rec, 'voucher.posted', v.id, c, { type: b.type, number: v.number, amount: rs(entries.reduce((a, e) => a + (e.amount > 0n ? e.amount : 0n), 0n)) });
          return reply.code(201).send(v);
        });
      });
      app.post('/vouchers/:id/reverse', async (req) => {
        const c = person(req, 'accounts.post');
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        const b = z.object({ reason: z.string().trim().min(3).max(300), date: day.optional() }).strict().parse(req.body);
        return tx(req, async (rec) => {
          const v = await rec.get('vouchers', id);
          if (!v) throw notFound('Voucher');
          if (v.source === 'inventory') throw new HttpError(409, 'from_inventory', 'This voucher comes from Inventory: correct it there (credit note, or IRN cancel + void) and Accounts follows');
          if (v.source === 'bill' || v.source === 'vendor_payment') throw new HttpError(409, 'use_bill', 'Reverse this from the bill or the payment');
          const r = await reverseVoucher(rec, id, { reason: b.reason, date: b.date ?? null, by: c.userId });
          await audit(rec, 'voucher.reversed', id, c, { reversal: r.number, reason: b.reason });
          return r;
        });
      });
      app.post('/vouchers/:id/notes', async (req, reply) => {
        const c = person(req, 'accounts.read');
        if (!can(c, 'accounts.export') && !can(c, 'accounts.post')) throw new HttpError(403, 'forbidden', 'Needs permission accounts.export or accounts.post');
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        const b = z.object({ body: z.string().trim().min(1).max(1000) }).strict().parse(req.body);
        return tx(req, async (rec) => { if (!(await rec.get('vouchers', id))) throw notFound('Voucher'); const nid = uuidv7(); await rec.insert('notes', { id: nid, voucher_id: id, body: b.body, by_user: c.userId, at: now() }); return reply.code(201).send({ id: nid }); });
      });

      // ---------------------------------------------------- ledger statement, cash book, bank book
      app.get('/books/:ledgerId', async (req, reply) => {
        const c = person(req, 'accounts.read');
        const { ledgerId } = z.object({ ledgerId: z.string().max(60) }).parse(req.params);
        const r = await range(req);
        const { format } = z.object({ format: z.enum(['json', 'csv']).default('json') }).passthrough().parse(req.query);
        if (format === 'csv') need(c, 'accounts.export');
        const st = await tx(req, (rec) => ledgerStatement(rec, ledgerId, r.from, r.to));
        if (!st) throw notFound('Ledger');
        if (format === 'json') return st;
        return send(reply, 'text/csv; charset=utf-8', `${st.ledger.name}-${r.from}-${r.to}.csv`, csv(['Date', 'Voucher', 'Type', 'Narration', 'Bill', 'Debit', 'Credit', 'Balance'],
          [['', '', '', 'Opening', '', 0, 0, Number(st.opening)], ...st.lines.map((l) => [String(l.date), String(l.number), String(l.type), String(l.narration ?? ''), String(l.billRef ?? ''), Number(l.dr), Number(l.cr), Number(l.balance)])]));
      });

      // ---------------------------------------------------- vendors, bills, expenses, vendor payments
      app.get('/vendors', async (req) => {
        person(req, 'accounts.read');
        return tx(req, async (rec) => {
          const open = new Map<string, bigint>();
          for (const b of await rec.find('bills', { kind: 'bill', status: 'posted' })) open.set(b.vendor_id as string, (open.get(b.vendor_id as string) ?? 0n) + paise(b.total) - paise(b.paid));
          return { data: (await rec.find('vendors', { deleted_at: null }, { orderBy: [['name', 'asc']] })).map((v) => ({ ...v, due: rs(open.get(v.id as string) ?? 0n) })) };
        });
      });
      app.post('/vendors', async (req, reply) => { const c = person(req, 'accounts.post'); const b = vendorBody.parse(req.body); return tx(req, async (rec) => { const v = await saveVendor(rec, b); await audit(rec, 'vendor.added', v.id as string, c, { name: b.name }); return reply.code(201).send(v); }); });
      app.patch('/vendors/:id', async (req) => { const c = person(req, 'accounts.post'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params); const b = vendorBody.parse(req.body); return tx(req, async (rec) => { const v = await saveVendor(rec, b, id); await audit(rec, 'vendor.changed', id, c, { name: b.name }); return v; }); });
      app.delete('/vendors/:id', async (req) => {
        const c = person(req, 'accounts.post');
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        return tx(req, async (rec) => {
          const v = await rec.get('vendors', id);
          if (!v || v.deleted_at) throw notFound('Vendor');
          if ((await rec.find('bills', { vendor_id: id, status: 'posted' })).some((b) => paise(b.total) > paise(b.paid))) throw new HttpError(409, 'open_bills', 'This vendor has open bills');
          await rec.update('vendors', { id }, { deleted_at: now() }); await audit(rec, 'vendor.removed', id, c);
          return { ok: true };
        });
      });
      app.get('/bills', async (req) => {
        person(req, 'accounts.read');
        const q = z.object({ kind: z.enum(['bill', 'expense']).optional(), vendorId: z.string().uuid().optional(), open: z.enum(['1', 'true']).optional(), limit: z.coerce.number().int().min(1).max(500).default(200) }).parse(req.query);
        return tx(req, async (rec) => {
          const w: Record<string, unknown> = {};
          if (q.kind) w.kind = q.kind; if (q.vendorId) w.vendor_id = q.vendorId;
          let rows = await rec.find('bills', w as never, { orderBy: [['bill_date', 'desc'], ['created_at', 'desc']], limit: q.limit });
          if (q.open) rows = rows.filter((b) => b.status === 'posted' && b.kind === 'bill' && paise(b.total) > paise(b.paid));
          return { data: rows.map((b) => ({ ...b, due: rs(paise(b.total) - paise(b.paid)) })) };
        });
      });
      app.get('/bills/:id', async (req) => {
        person(req, 'accounts.read');
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        return tx(req, async (rec) => { const b = await rec.get('bills', id); if (!b) throw notFound('Bill'); return { ...b, lines: await rec.find('bill_lines', { bill_id: id }, { orderBy: [['line_no', 'asc']] }) }; });
      });
      app.post('/bills', async (req, reply) => {
        const c = person(req, 'accounts.post');
        const b = billBody.parse(req.body);
        if (b.kind === 'expense' && b.paidFrom) need(c, 'accounts.pay');
        const ws = await wsOf(req.ctx.tenantId);
        return tx(req, async (rec) => {
          const s = await settings(rec);
          const r = await createBill(rec, b, c, s.businessState ?? ws.stateCode);
          await audit(rec, b.kind === 'expense' ? 'expense.posted' : 'bill.posted', r.id, c, { billNo: b.billNo ?? null, total: r.total, reverseCharge: b.reverseCharge });
          return reply.code(201).send({ ...r, photo: 'Bill photos in your Google Drive come later (One does not offer apps a Drive upload yet). Keep the paper bill or its number.' });
        });
      });
      app.post('/bills/:id/reverse', async (req) => {
        const c = person(req, 'accounts.post');
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        const b = z.object({ reason: z.string().trim().min(3).max(300) }).strict().parse(req.body);
        return tx(req, async (rec) => { const r = await reverseBill(rec, id, b.reason, c); await audit(rec, 'bill.reversed', id, c, { reason: b.reason, reversal: r.number }); return r; });
      });
      app.get('/vendor-payments', async (req) => {
        person(req, 'accounts.read');
        const q = z.object({ vendorId: z.string().uuid().optional() }).parse(req.query);
        return tx(req, async (rec) => ({ data: await rec.find('bill_payments', q.vendorId ? { vendor_id: q.vendorId } : {}, { orderBy: [['date', 'desc'], ['created_at', 'desc']], limit: 500 }) }));
      });
      app.post('/vendor-payments', async (req, reply) => {
        const c = person(req, 'accounts.pay');
        const b = paymentBody.parse(req.body);
        return tx(req, async (rec) => { const r = await payVendor(rec, b, c); await audit(rec, 'vendor.paid', r.id, c, { vendorId: b.vendorId, amount: rs(b.amount) }); return reply.code(201).send(r); });
      });
      app.post('/vendor-payments/:id/reverse', async (req) => {
        const c = person(req, 'accounts.pay');
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        const b = z.object({ reason: z.string().trim().min(3).max(300) }).strict().parse(req.body);
        return tx(req, async (rec) => { const r = await reversePayment(rec, id, b.reason, c); await audit(rec, 'vendor_payment.reversed', id, c, { reason: b.reason }); return r; });
      });
      app.get('/ageing', async (req) => {
        person(req, 'accounts.read');
        const q = z.object({ kind: z.enum(['debtors', 'creditors']).default('debtors'), asOf: day.optional() }).parse(req.query);
        const asOf = q.asOf ?? await today(req.ctx.tenantId);
        return tx(req, async (rec) => ({ kind: q.kind, asOf, data: q.kind === 'debtors' ? await debtorAgeing(rec, asOf) : await creditorAgeing(rec, asOf) }));
      });

      // ---------------------------------------------------- reports
      app.get('/reports/trial-balance', async (req) => { person(req, 'accounts.read'); const r = await range(req); return tx(req, (rec) => trialBalance(rec, r.from, r.to)); });
      app.get('/reports/pl', async (req) => { person(req, 'accounts.read'); const r = await range(req); return tx(req, (rec) => profitLoss(rec, r.from, r.to)); });
      app.get('/reports/bs', async (req) => {
        person(req, 'accounts.read');
        const q = z.object({ asOf: day.optional() }).parse(req.query);
        const asOf = q.asOf ?? await today(req.ctx.tenantId);
        return tx(req, (rec) => balanceSheet(rec, asOf));
      });
      // Excel of the trial balance, P&L and balance sheet together
      app.get('/reports/download', async (req, reply) => {
        const c = person(req, 'accounts.export');
        const r = await range(req);
        const body = await tx(req, async (rec) => {
          const [tb, pl, bs] = [await trialBalance(rec, r.from, r.to), await profitLoss(rec, r.from, r.to), await balanceSheet(rec, r.to)];
          await logExport(rec, c, 'reports', { from: r.from, to: r.to });
          return workbook([
            { name: 'Trial balance', head: ['Ledger', 'Group', 'Debit', 'Credit'], rows: [...tb.rows.map((x) => [x.ledger, x.group, Number(x.dr), Number(x.cr)]), ['Total', '', Number(tb.totalDr), Number(tb.totalCr)]] },
            { name: 'Profit and loss', head: ['Part', 'Ledger', 'Amount'], rows: [
              ['Opening stock', '', Number(pl.trading.openingStock)], ...pl.trading.expenses.map((x) => ['Direct expense', x.ledger, Number(x.amount)]), ...pl.trading.income.map((x) => ['Direct income', x.ledger, Number(x.amount)]),
              ['Closing stock', '', Number(pl.trading.closingStock)], ['Gross profit', '', Number(pl.grossProfit)], ...pl.indirect.expenses.map((x) => ['Indirect expense', x.ledger, Number(x.amount)]),
              ...pl.indirect.income.map((x) => ['Indirect income', x.ledger, Number(x.amount)]), ['Net profit', '', Number(pl.netProfit)]] },
            { name: 'Balance sheet', head: ['Side', 'Group', 'Ledger', 'Amount'], rows: [
              ...bs.liabilities.flatMap((g) => g.ledgers.map((l) => ['Liabilities', g.group, l.ledger, Number(l.amount)])), ['Liabilities', 'Total', '', Number(bs.totalLiabilities)],
              ...bs.assets.flatMap((g) => g.ledgers.map((l) => ['Assets', g.group, l.ledger, Number(l.amount)])), ['Assets', 'Total', '', Number(bs.totalAssets)]] }]);
        });
        return send(reply, 'application/vnd.ms-excel', `accounts-${r.from}-${r.to}.xls`, body);
      });

      // ---------------------------------------------------- closing stock (typed by hand per period in v1)
      app.get('/closing-stock', async (req) => { person(req, 'accounts.read'); return tx(req, async (rec) => ({ data: await rec.find('closing_stock', {}, { orderBy: [['date', 'desc']] }) })); });
      app.put('/closing-stock', async (req) => {
        const c = person(req, 'accounts.settings');
        const b = z.object({ date: day, amount: money, note: z.string().max(300).nullable().optional() }).strict().parse(req.body);
        return tx(req, async (rec) => {
          const s = await settings(rec);
          if (s.lockedUntil && b.date <= s.lockedUntil) throw new HttpError(409, 'period_locked', `The books are locked till ${s.lockedUntil}`);
          const row = { amount: rs(paise(b.amount)), note: b.note ?? null, by_user: c.userId, updated_at: now() };
          if (await rec.get('closing_stock', b.date)) await rec.update('closing_stock', { date: b.date }, row); else await rec.insert('closing_stock', { date: b.date, ...row });
          await audit(rec, 'closing_stock', b.date, c, { amount: row.amount });
          return { date: b.date, ...row };
        });
      });

      // ---------------------------------------------------- period lock
      app.get('/lock', async (req) => { person(req, 'accounts.read'); return tx(req, async (rec) => ({ lockedUntil: (await settings(rec)).lockedUntil, history: await rec.find('periods', {}, { orderBy: [['at', 'desc'], ['id', 'desc']], limit: 50 }) })); });
      app.post('/lock', async (req) => {
        const c = person(req, 'accounts.settings');
        const b = z.object({ until: day, reason: z.string().max(300).nullable().optional() }).strict().parse(req.body);
        return tx(req, async (rec) => {
          const s = await settings(rec);
          if (s.lockedUntil && b.until < s.lockedUntil) throw new HttpError(409, 'use_unlock', 'To move the lock back, unlock (owner or admin)');
          await saveSettings(rec, { lockedUntil: b.until });
          await rec.insert('periods', { id: uuidv7(), action: 'lock', locked_until: b.until, previous: s.lockedUntil, reason: b.reason ?? null, by_user: c.userId, at: now() });
          await audit(rec, 'period.locked', b.until, c, { previous: s.lockedUntil });
          return { lockedUntil: b.until };
        });
      });
      app.post('/unlock', async (req) => {
        const c = person(req, 'accounts.settings');
        if (!isOwnerOrAdmin(c)) throw new HttpError(403, 'forbidden', 'Only the owner or an admin can unlock the books');
        const b = z.object({ until: day.nullable().default(null), reason: z.string().trim().min(3).max(300) }).strict().parse(req.body);
        return tx(req, async (rec) => {
          const s = await settings(rec);
          if (b.until && s.lockedUntil && b.until >= s.lockedUntil) throw bad('Unlock moves the lock date back');
          await saveSettings(rec, { lockedUntil: b.until });
          await rec.insert('periods', { id: uuidv7(), action: 'unlock', locked_until: b.until, previous: s.lockedUntil, reason: b.reason, by_user: c.userId, at: now() });
          await audit(rec, 'period.unlocked', b.until, c, { previous: s.lockedUntil, reason: b.reason });
          return { lockedUntil: b.until };
        });
      });

      // ---------------------------------------------------- Inventory events: log, retry, rebuild (back-fill)
      app.get('/events', async (req) => {
        person(req, 'accounts.read');
        const q = z.object({ status: z.enum(['posted', 'duplicate', 'skipped', 'waiting', 'failed', 'reversed']).optional() }).parse(req.query);
        return tx(req, async (rec) => ({ data: await rec.find('event_log', q.status ? { status: q.status } : {}, { orderBy: [['created_at', 'desc']], limit: 200 }) }));
      });
      app.post('/events/:id/retry', async (req) => {
        const c = person(req, 'accounts.post');
        const { id } = z.object({ id: z.string().min(1).max(100) }).parse(req.params);
        return retry(req.ctx.tenantId, await req.store(), id, c.userId);
      });
      app.post('/events/retry-failed', async (req) => {
        const c = person(req, 'accounts.post');
        const store = await req.store();
        const rows = await store.records(({ rec }) => rec.find('event_log', { status: { in: ['failed', 'waiting'] } }, { limit: 200 }));
        const out = [];
        for (const r of rows) out.push(await retry(req.ctx.tenantId, store, r.event_id as string, c.userId));
        return { data: out };
      });
      app.post('/rebuild', async (req) => {
        const c = person(req, 'accounts.settings');
        const b = z.object({ from: day.optional(), to: day.optional() }).strict().parse(req.body ?? {});
        const store = await req.store();
        const s = await store.records(async ({ rec }) => { await ensureChart(rec); return settings(rec); });
        if (!s.booksStart) throw new HttpError(409, 'not_set_up', 'Choose the books start date first');
        const from = b.from && b.from > s.booksStart ? b.from : s.booksStart;
        return { from, to: b.to ?? await today(req.ctx.tenantId), ...(await rebuild(req.ctx.tenantId, store, from, b.to ?? await today(req.ctx.tenantId), c.userId)) };
      });

      // ---------------------------------------------------- GST returns
      app.get('/gst/gstr1', async (req) => {
        person(req, 'accounts.read');
        const q = z.object({ month }).parse(req.query);
        const ws = await wsOf(req.ctx.tenantId);
        return tx(req, async (rec) => { const g = await gstr1(rec, q.month, ws); return { month: g.month, totals: g.totals, rows: g.rows, warning: g.warning, sections: Object.keys(g.json).filter((k) => !['gstin', 'fp', 'version', 'hash'].includes(k)) }; });
      });
      app.get('/gst/gstr1/download', async (req, reply) => {
        const c = person(req, 'accounts.export');
        const q = z.object({ month, format: z.enum(['json', 'xls', 'csv']).default('json'), section: z.enum(['b2b', 'b2cl', 'b2cs', 'cdnr', 'cdnur', 'hsn', 'docs']).optional() }).parse(req.query);
        const ws = await wsOf(req.ctx.tenantId);
        const g = await tx(req, async (rec) => { const x = await gstr1(rec, q.month, ws); await logExport(rec, c, `gstr1.${q.format}`, { period: q.month, counts: x.totals }); return x; });
        const fp = g.json.fp as string;
        if (q.format === 'json') return send(reply, 'application/json', `GSTR1_${ws.gstin ?? 'NOGSTIN'}_${fp}.json`, JSON.stringify(g.json));
        if (q.format === 'xls') return send(reply, 'application/vnd.ms-excel', `GSTR1_${fp}.xls`, gstr1Workbook(g));
        const sec = q.section ?? 'b2b';
        return send(reply, 'text/csv; charset=utf-8', `GSTR1_${fp}_${sec}.csv`, csv(GSTR1_HEADS[sec]!, g.rows[sec] ?? []));
      });
      app.get('/gst/gstr3b', async (req) => {
        person(req, 'accounts.read');
        const q = z.object({ month }).parse(req.query);
        const ws = await wsOf(req.ctx.tenantId);
        return tx(req, (rec) => gstr3b(rec, q.month, ws));
      });
      app.get('/gst/gstr3b/download', async (req, reply) => {
        const c = person(req, 'accounts.export');
        const q = z.object({ month, format: z.enum(['xls', 'csv']).default('xls') }).parse(req.query);
        const ws = await wsOf(req.ctx.tenantId);
        const g = await tx(req, async (rec) => { const x = await gstr3b(rec, q.month, ws); await logExport(rec, c, `gstr3b.${q.format}`, { period: q.month }); return x; });
        const t = (label: string, x: { taxable?: string; igst: string; cgst: string; sgst: string; cess: string }) => [label, Number(x.taxable ?? 0), Number(x.igst), Number(x.cgst), Number(x.sgst), Number(x.cess)];
        const rows = [t('3.1(a) Outward taxable supplies', g.t31.a), t('3.1(c) Nil rated / exempted', g.t31.c), t('3.1(d) Inward supplies (reverse charge)', g.t31.d),
          t('4(A)(3) ITC: inward reverse charge', g.t4.a3), t('4(A)(5) ITC: all other', g.t4.a5), t('4(B)(1) ITC reversed: section 17(5)', g.t4.b1), t('4(C) Net ITC available', g.t4.net),
          t('Tax payable after ITC (estimate)', g.payableAfterItc), ...g.t32.map((x) => ['3.2 Inter-state to unregistered — POS ' + x.pos, Number(x.taxable), Number(x.igst), 0, 0, 0])];
        const head = ['Table', 'Taxable value', 'IGST', 'CGST', 'SGST', 'Cess'];
        return q.format === 'csv' ? send(reply, 'text/csv; charset=utf-8', `GSTR3B_${q.month}.csv`, csv(head, rows)) : send(reply, 'application/vnd.ms-excel', `GSTR3B_${q.month}.xls`, workbook([{ name: 'GSTR-3B', head, rows }]));
      });

      // ---------------------------------------------------- Tally export of the journals (masters + vouchers)
      app.get('/tally', async (req, reply) => {
        const c = person(req, 'accounts.export');
        const r = await range(req);
        const q = z.object({ part: z.enum(['masters', 'vouchers', 'check']).default('check'), includeInventory: z.enum(['0', '1']).optional() }).passthrough().parse(req.query);
        const ws = await wsOf(req.ctx.tenantId);
        const x = await tx(req, async (rec) => {
          const out = await tallyExport(rec, r.from, r.to, { company: ws.name, ...(q.includeInventory ? { includeInventory: q.includeInventory === '1' } : {}) });
          if (q.part !== 'check') await logExport(rec, c, `tally.${q.part}`, { from: r.from, to: r.to, counts: { vouchers: out.vouchers, problems: out.problems.length } });
          return out;
        });
        if (q.part === 'check') return { from: r.from, to: r.to, vouchers: x.vouchers, problems: x.problems };
        if (x.problems.length) throw new HttpError(422, 'tally_problems', x.problems.slice(0, 10).join('; '));
        return send(reply, 'application/xml; charset=utf-8', `accounts-tally-${q.part}-${r.from}-${r.to}.xml`, q.part === 'masters' ? x.mastersXml : x.vouchersXml);
      });

      // ---------------------------------------------------- Checks (green / red)
      app.get('/checks', async (req) => {
        person(req, 'accounts.read');
        const r = await range(req);
        const ws = await wsOf(req.ctx.tenantId);
        const inv = await core.call<Record<string, string>>('inventory', '/accounts_totals', { tenantId: req.ctx.tenantId, method: 'POST', body: { from: r.from, to: r.to } }).catch((e: unknown) => ({ error: errText(e) }) as Record<string, string>);
        return tx(req, async (rec) => {
          const checks: { key: string; label: string; ok: boolean | null; detail: string }[] = [];
          // 1. every voucher Dr = Cr; all entries together
          const vs = (await rec.find('vouchers', { date: { gte: r.from } } as never)).filter((v) => String(v.date) <= r.to);
          const es = vs.length ? await rec.find('entries', { voucher_id: { in: vs.map((v) => v.id) } }) : [];
          const byV = new Map<string, bigint>();
          for (const e of es) byV.set(e.voucher_id as string, (byV.get(e.voucher_id as string) ?? 0n) + paise(e.dr) - paise(e.cr));
          const bad = [...byV.entries()].filter(([, v]) => v !== 0n);
          checks.push({ key: 'dr_cr', label: 'Every voucher: debit = credit', ok: bad.length === 0, detail: bad.length ? `${bad.length} voucher(s) do not balance` : `${vs.length} vouchers checked` });
          const tb = await trialBalance(rec, r.from, r.to);
          checks.push({ key: 'trial_balance', label: 'Trial balance balances', ok: tb.balanced && paise(tb.openingDifference) === 0n, detail: paise(tb.openingDifference) ? `Opening balances differ by Rs ${rs(abs(paise(tb.openingDifference)))} (Opening Difference)` : `Dr ${tb.totalDr} = Cr ${tb.totalCr}` });
          const mine = await inventoryTotalsInBooks(rec, r.from, r.to);
          const cmp = (key: string, label: string, a: string, b: string | undefined) => checks.push({ key, label, ok: inv.error ? null : paise(a) === paise(b ?? '0'), detail: inv.error ? `Inventory not reachable: ${inv.error}` : `Accounts ${a} · Inventory ${b}` });
          cmp('sales', 'Sales (invoices − credit notes) = Inventory', mine.netSales, inv.netSales);
          cmp('receipts', 'Receipts = Inventory payments', mine.receipts, inv.receipts);
          cmp('receivables', 'Customers (Sundry Debtors) movement = Inventory ledger', mine.receivableMovement, inv.receivableMovement);
          cmp('output_gst', 'Output GST = Inventory invoices', mine.outputGst, inv.outputGst);
          const failed = await rec.count('event_log', { status: 'failed' }), waiting = await rec.count('event_log', { status: 'waiting' });
          checks.push({ key: 'events', label: 'Inventory documents all posted', ok: failed + waiting === 0, detail: failed + waiting ? `${failed} failed, ${waiting} waiting — Retry, or Rebuild from Inventory` : 'Nothing pending' });
          // GSTR-1 of the last month in the range: HSN summary = B2B + B2C
          const g = await gstr1(rec, r.to.slice(0, 7), ws);
          checks.push({ key: 'gstr1_hsn', label: `GSTR-1 ${r.to.slice(0, 7)}: HSN summary = invoices`, ok: g.totals.match, detail: `Documents ${g.totals.documentsTaxable} · HSN ${g.totals.hsnTaxable}` });
          const s = await settings(rec);
          checks.push({ key: 'closing_stock', label: 'Closing stock typed for the period end', ok: !!(await rec.get('closing_stock', r.to)), detail: (await rec.get('closing_stock', r.to)) ? 'Typed' : `Type the closing stock for ${r.to} (Reports → Closing stock)` });
          return { ...r, setUp: !!s.booksStart, lockedUntil: s.lockedUntil, checks, inventory: inv, accounts: mine, note: 'Our numbers help you and your CA; verify with your CA before filing.' };
        });
      });

      app.get('/audit', async (req) => { person(req, 'accounts.settings'); return tx(req, async (rec) => ({ data: await rec.find('audit', {}, { orderBy: [['created_at', 'desc'], ['id', 'desc']], limit: 200 }) })); });
      app.get('/exports', async (req) => { person(req, 'accounts.read'); return tx(req, async (rec) => ({ data: await rec.find('exports', {}, { orderBy: [['at', 'desc']], limit: 100 }) })); });
    }
  });
}
