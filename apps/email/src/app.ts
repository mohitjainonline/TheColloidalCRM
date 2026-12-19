import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { simpleParser } from 'mailparser';
import { HttpError, StoreManager, createAppServer, requirePerm, switchOn, uuidv7, type CoreClient, type KeyInput, type Records, type Row, type StoreManagerOptions, type StoreResolver, type TenantContext } from '@crm/app-sdk';
import { manifest } from './manifest.js';
import { schema } from './schema.js';
import { PRESETS, presetOf } from './presets.js';
import { checkMailHost, defaultLookup, type Lookup } from './safety.js';
import { compose, realDriver, serverSavesSent, type Addr, type HeaderMsg, type MailAccount, type MailDriver, type MailSession } from './mail.js';
import { safeHtml, textToHtml } from './sanitize.js';
import { VARIABLES, dateText, fill, missingIn, money, unknownVariables, variablesIn } from './templates.js';
import { seesAll, seesThread, type CustomerOwners } from './visibility.js';

/** The app's stores: tables (or Sheet tabs) come from the records schema, so any engine works. */

/** The Leads app's rule shape for lead emails, and the same match it applies (a portal by its sending domain, or words). */
interface LeadMailRule { provider?: string | null; from?: string | null; subject?: string | null }
const PORTAL_DOMAINS: Record<string, string[]> = { indiamart: ['indiamart.com'], justdial: ['justdial.com'], tradeindia: ['tradeindia.com'], '99acres': ['99acres.com'], magicbricks: ['magicbricks.com'],
  housing: ['housing.com'], nobroker: ['nobroker.in', 'nobroker.com'], squareyards: ['squareyards.com'], sulekha: ['sulekha.com'], exportersindia: ['exportersindia.com'] };
export function mailRuleHit(rules: LeadMailRule[], from: string, subject: string): boolean {
  const f = from.toLowerCase(), sj = subject.toLowerCase(), dom = f.split('@')[1] ?? '';
  return rules.some((r) => {
    if (!r.provider && !r.from && !r.subject) return false;
    if (r.provider && r.provider !== 'any' && !(PORTAL_DOMAINS[r.provider] ?? []).some((d) => dom === d || dom.endsWith(`.${d}`))) return false;
    if (r.from && !f.includes(r.from.toLowerCase())) return false;
    if (r.subject && !sj.includes(r.subject.toLowerCase())) return false;
    return true;
  });
}

export function buildStores(resolver: StoreResolver, maxStores?: number, more: Partial<StoreManagerOptions> = {}): StoreManager {
  return new StoreManager({ manifest, schema, resolver, migrationsDir: '/nonexistent', maxStores, ...more });
}

export const FIRST_SYNC_DAYS = 90;                 // the first sync reads the last 90 days; older mail stays on the server
const MAX_FOLDERS = 25;
const MAX_PER_SYNC = 500;                          // per folder per sync (the rest comes next time)
const MAX_ATTACH_BYTES = 4 * 1024 * 1024;          // what may be attached from One (all files together)
const SESSION_IDLE_MS = 3 * 60_000;
const CUSTOMER_TTL_MS = 60_000;
const SYNC_EVERY_MS = 2 * 60_000;                  // the worker asks every minute; a mailbox is read at most this often

const uuid = z.string().uuid();
const email = z.string().trim().toLowerCase().email().max(254);
const addr = z.union([email.transform((address) => ({ address, name: '' })), z.object({ address: email, name: z.string().trim().max(120).default('') })]);
const addrList = z.array(addr).max(50).default([]);
const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : typeof v === 'string' ? (JSON.parse(v) as T[]) : []);
const norm = (s: string) => s.replace(/^\s*((re|fwd?|aw|sv)\s*:\s*)+/i, '').trim();

export interface EmailAppOptions {
  corePublicKey: KeyInput; stores: StoreManager; core: CoreClient;
  driver?: MailDriver; lookup?: Lookup; now?: () => Date; logger?: boolean;
}

/**
 * Email (N7): the business's own mailbox inside One. The subscriber connects it themselves (IMAP to read, SMTP to send,
 * the password sealed by core's vault); One keeps an index (threads, senders, subjects, snippets) in the business's own
 * store and reads full messages and attachments from the mail server when someone opens them. Mail is linked to
 * customers by their email address; who sees which thread follows "Kya dikhe" → Email (visibility.ts). AI drafts,
 * summaries, templates and order drafts come from the AI app with the person's own AI key and scope.
 */
export function buildEmailApp(o: EmailAppOptions) {
  const { core, stores } = o;
  const driver = o.driver ?? realDriver;
  const lookup = o.lookup ?? defaultLookup;
  const now = o.now ?? (() => new Date());

  // ------------------------------------------------------------ the mailbox: account (password from the vault), sessions
  const account = async (tid: string, m: Row): Promise<MailAccount> => {
    const pass = await core.vault.open(tid, `mbx:${m.id}`, m.secret_sealed as string);
    const imap = await checkMailHost(m.imap_host as string, Number(m.imap_port), 'imap', lookup);
    const smtp = await checkMailHost(m.smtp_host as string, Number(m.smtp_port), 'smtp', lookup);
    return { imap, smtp, user: m.username as string, pass };
  };
  const sessions = new Map<string, { s: Promise<MailSession>; at: number }>();
  const session = async (tid: string, m: Row): Promise<MailSession> => {
    const k = `${tid}:${m.id}`;
    const hit = sessions.get(k);
    if (hit && Date.now() - hit.at < SESSION_IDLE_MS) { hit.at = Date.now(); return hit.s; }
    if (hit) { sessions.delete(k); hit.s.then((s) => s.close()).catch(() => {}); }
    const s = account(tid, m).then((a) => driver.open(a));
    sessions.set(k, { s, at: Date.now() });
    s.catch(() => sessions.delete(k));
    return s;
  };
  const dropSession = (tid: string, id: unknown) => { const k = `${tid}:${id}`; const hit = sessions.get(k); sessions.delete(k); hit?.s.then((s) => s.close()).catch(() => {}); };
  /** A mail server call; a failure closes the session (the next call opens a new one) and answers in plain words. */
  const onServer = async <T>(tid: string, m: Row, fn: (s: MailSession) => Promise<T>): Promise<T> => {
    try { return await fn(await session(tid, m)); }
    catch (e) {
      dropSession(tid, m.id);
      if (e instanceof HttpError) throw e;
      throw new HttpError(502, 'mail_server', `The mail server did not answer (${serverReason(e)}). Try again in a minute.`);
    }
  };
  const timers = setInterval(() => { for (const [k, v] of sessions) if (Date.now() - v.at > SESSION_IDLE_MS) { sessions.delete(k); v.s.then((s) => s.close()).catch(() => {}); } }, 60_000);
  timers.unref();

  const mailboxOf = async (rec: Records): Promise<Row | undefined> => (await rec.find('mailboxes', {}, { orderBy: [['created_at', 'asc']], limit: 1 }))[0];
  const needMailbox = async (req: FastifyRequest) => {
    const m = await (await req.store()).records(({ rec }) => mailboxOf(rec));
    if (!m) throw new HttpError(409, 'no_mailbox', 'Connect your mailbox first (Email → Connect).');
    return m;
  };

  // ------------------------------------------------------------ customers: email address -> customer, customer -> salesperson
  const custCache = new Map<string, { at: number; byEmail: Map<string, string[]>; owners: CustomerOwners; names: Map<string, string> }>();
  const customers = async (tid: string) => {
    const hit = custCache.get(tid);
    if (hit && Date.now() - hit.at < CUSTOMER_TTL_MS) return hit;
    const byEmail = new Map<string, string[]>(); const owners: CustomerOwners = new Map(); const names = new Map<string, string>();
    for (let offset = 0; offset < 10_000; offset += 100) {
      const page = await core.customers.list(tid, { limit: 100, offset }).catch(() => []);
      for (const c of page) {
        owners.set(c.id, c.assigned_user_id ?? null); names.set(c.id, c.business_name);
        const e = c.email?.trim().toLowerCase();
        if (e) byEmail.set(e, [...(byEmail.get(e) ?? []), c.id]);
      }
      if (page.length < 100) break;
    }
    const v = { at: Date.now(), byEmail, owners, names };
    custCache.set(tid, v);
    if (custCache.size > 2000) custCache.delete(custCache.keys().next().value!);
    return v;
  };

  // ------------------------------------------------------------ sync: the server's folders and new mail into the index
  // one sync per mailbox at a time: a second call (the worker's timer, "Refresh", the sync right after connecting) waits for
  // the running one and then runs itself, so the same mail is never indexed twice at once
  const running = new Map<string, Promise<unknown>>();
  function syncMailbox(tid: string, m: Row, o: { force?: boolean } = {}): ReturnType<typeof syncOnce> {
    const k = `${tid}:${String(m.id)}`;
    const prev = running.get(k) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => syncOnce(tid, m, o));
    running.set(k, next);
    void next.finally(() => { if (running.get(k) === next) running.delete(k); }).catch(() => {});
    return next;
  }
  async function syncOnce(tid: string, m: Row, o: { force?: boolean } = {}) {
    if (!o.force && m.last_sync_at && Date.now() - new Date(m.last_sync_at as Date).getTime() < SYNC_EVERY_MS) return { skipped: true };
    const store = await stores.forTenant(tid);
    const first = !m.last_sync_at;
    const cust = await customers(tid);
    let added = 0;
    const fresh: { thread: string; from: string; subject: string; customers: string[]; folder: string; uid: number; fromAddr: string; messageId: string | null; seen: boolean }[] = [];
    try {
      const s = await session(tid, m);
      const remote = (await s.folders()).slice(0, MAX_FOLDERS);
      for (const f of remote) {
        const st = await s.folderState(f.path);
        const known = await store.records(({ rec }) => rec.find('folders', { mailbox_id: m.id as string, path: f.path }));
        let row = known[0];
        const renumbered = row && row.uid_validity && row.uid_validity !== st.uidValidity;
        if (!row || renumbered) {
          await store.records(async ({ rec }) => {
            if (renumbered) await rec.delete('messages', { mailbox_id: m.id as string, folder: f.path });
            if (row) await rec.update('folders', { id: row.id as string }, { uid_validity: st.uidValidity, last_uid: 0, updated_at: now() });
            else await rec.insert('folders', { id: uuidv7(), mailbox_id: m.id as string, path: f.path, name: f.name, special_use: f.specialUse, uid_validity: st.uidValidity, last_uid: 0, total: 0, unread: 0, updated_at: now() });
          });
          row = (await store.records(({ rec }) => rec.find('folders', { mailbox_id: m.id as string, path: f.path })))[0]!;
        }
        const lastUid = Number(row.last_uid ?? 0);
        const heads = st.uidNext - 1 > lastUid
          ? await s.headers(f.path, lastUid ? { sinceUid: lastUid, max: MAX_PER_SYNC } : { sinceDate: new Date(m.sync_since as Date), max: MAX_PER_SYNC })
          : [];
        heads.sort((a, b) => a.uid - b.uid);
        const sent = f.specialUse === '\\Sent';
        for (const h of heads) {
          const r = await store.records(({ rec }) => indexMessage(rec, m, f.path, sent, h, cust.byEmail));
          if (r.added) {
            added++;
            if (!first && !sent && f.specialUse === '\\Inbox') fresh.push({ thread: r.threadId, from: h.from?.name || h.from?.address || 'Someone', subject: h.subject, customers: r.customers, folder: f.path, uid: h.uid, fromAddr: (h.from?.address ?? '').toLowerCase(), messageId: h.messageId ?? null, seen: !!h.seen });
          }
        }
        // after reading by date (the first time), everything up to now counts as read: older mail is not picked up later
        const byDate = !lastUid && heads.length < MAX_PER_SYNC;
        const top = Math.max(lastUid, byDate ? st.uidNext - 1 : 0, ...heads.map((h) => h.uid));
        await store.records(({ rec }) => rec.update('folders', { id: row!.id as string }, { last_uid: top, total: st.messages, unread: st.unseen, updated_at: now() }));
      }
      await store.records(({ rec }) => rec.update('mailboxes', { id: m.id as string }, { status: 'connected', last_error: null, last_sync_at: now(), updated_at: now() }));
      await leadMails(tid, s, fresh).catch(() => {});   // never stops the mailbox's sync
      await ticketMails(tid, s, fresh).catch(() => {});   // N10: Helpdesk tickets from mails with the business's words
    } catch (e) {
      dropSession(tid, m.id);
      await store.records(({ rec }) => rec.update('mailboxes', { id: m.id as string }, { status: 'error', last_error: `Could not read the mailbox: ${serverReason(e)}`, updated_at: now() }));
      return { error: serverReason(e), added };
    }
    // the bell: new mail, for those who may see it (a customer's mail: their salesperson and those who see all customers;
    // an unknown sender's: those who manage the mailbox). One notification per thread per day.
    for (const n of fresh.filter((x) => x.thread && !x.seen).slice(0, 20)) {
      const owner = n.customers.map((c) => cust.owners.get(c)).find(Boolean) ?? undefined;
      await core.notifications.notify(tid, {
        kind: 'email.new', title: `✉️ ${n.from.slice(0, 60)}`, body: n.subject.slice(0, 200), link: `/app/x/email/t/${n.thread}`,
        perm: 'email.read', allPerm: n.customers.length ? 'customer.all' : 'email.manage', ...(owner ? { userId: owner } : {}), groupKey: `email:${n.thread}`
      }).catch(() => {});
    }
    return { added };
  }

  /**
   * Lead emails (Leads app → Lead sources → "Lead emails (rules)"): new inbox mails that match the business's rules (a
   * portal by its sending domain, or words in the sender / subject) are read once and handed to the Leads app, which
   * makes the lead or keeps the mail in "To check". The rules are asked from the Leads app (a minute's cache); a
   * business without the Leads app, or with the source off, costs nothing.
   */
  async function leadMails(tid: string, s: MailSession, fresh: { folder: string; uid: number; fromAddr: string; subject: string; messageId: string | null; from: string }[]) {
    if (!fresh.length) return;
    const rules = await leadRules(tid);
    if (!rules.length) return;
    for (const f of fresh.filter((x) => mailRuleHit(rules, x.fromAddr, x.subject)).slice(0, 20)) {
      const raw = await s.source(f.folder, f.uid).catch(() => null);
      let text = '';
      if (raw) { try { const p = await simpleParser(raw); text = (p.text ?? '').slice(0, 20_000); } catch { text = ''; } }
      await core.call('leads', '/mail_in', { tenantId: tid, method: 'POST', body: { from: { address: f.fromAddr, name: f.from === f.fromAddr ? '' : f.from.slice(0, 200) }, subject: f.subject.slice(0, 300), text, messageId: f.messageId } }).catch(() => {});
    }
  }
  /**
   * Helpdesk tickets from mail (N10): new inbox mails whose subject / sender has one of the business's words
   * ("complaint", "damaged"…, Helpdesk → Settings) go to the Helpdesk app (a new ticket, or the sender's open one).
   * The words are asked from the Helpdesk app (a minute's cache); a business without it costs nothing.
   */
  const ticketWordsCache = new Map<string, { at: number; words: string[] }>();
  async function ticketMails(tid: string, s: MailSession, fresh: { folder: string; uid: number; fromAddr: string; subject: string; messageId: string | null; from: string }[]) {
    if (!fresh.length) return;
    let hit = ticketWordsCache.get(tid);
    if (!hit || Date.now() - hit.at > 60_000) {
      const r = await core.call<{ enabled: boolean; words: string[] }>('helpdesk', '/mail_rules', { tenantId: tid, method: 'POST', body: {} }).catch(() => ({ enabled: false, words: [] }));
      hit = { at: Date.now(), words: r.enabled ? r.words.map((w) => w.toLowerCase()) : [] };
      ticketWordsCache.set(tid, hit);
    }
    if (!hit.words.length) return;
    for (const f of fresh.filter((x) => hit!.words.some((w) => `${x.subject} ${x.fromAddr} ${x.from}`.toLowerCase().includes(w))).slice(0, 20)) {
      const raw = await s.source(f.folder, f.uid).catch(() => null);
      let text = '';
      if (raw) { try { const p = await simpleParser(raw); text = (p.text ?? '').slice(0, 20_000); } catch { text = ''; } }
      await core.call('helpdesk', '/mail_in', { tenantId: tid, method: 'POST', body: { from: { address: f.fromAddr, name: f.from === f.fromAddr ? '' : f.from.slice(0, 200) }, subject: f.subject.slice(0, 300), text, messageId: f.messageId } }).catch(() => {});
    }
  }
  const rulesCache = new Map<string, { at: number; rules: LeadMailRule[] }>();
  async function leadRules(tid: string): Promise<LeadMailRule[]> {
    const hit = rulesCache.get(tid);
    if (hit && Date.now() - hit.at < 60_000) return hit.rules;
    const r = await core.call<{ enabled: boolean; rules: LeadMailRule[] }>('leads', '/mail_rules', { tenantId: tid, method: 'POST', body: {} }).catch(() => ({ enabled: false, rules: [] }));
    const rules = r.enabled ? r.rules : [];
    rulesCache.set(tid, { at: Date.now(), rules });
    return rules;
  }

  /** One message into the index: its thread (by References / In-Reply-To), its customers, the thread's counters. */
  async function indexMessage(rec: Records, m: Row, folder: string, sent: boolean, h: HeaderMsg, byEmail: Map<string, string[]>) {
    if ((await rec.find('messages', { mailbox_id: m.id as string, folder, uid: h.uid })).length) return { added: false, threadId: '', customers: [] as string[] };
    const own = String(m.email).toLowerCase();
    // a mail sent from One is already indexed (folder "(sent)"), and a mail moved from One waits in its new folder without
    // a number (uid <= 0): the server's copy takes that row's place, so the thread stays one thread
    if (h.messageId) {
      const pending = (await rec.find('messages', { mailbox_id: m.id as string, message_id: h.messageId, folder: '(sent)' }))[0]
        ?? (await rec.find('messages', { mailbox_id: m.id as string, message_id: h.messageId, folder, uid: { lte: 0 } }))[0];
      if (pending) { await rec.update('messages', { id: pending.id as string }, { folder, uid: h.uid }); return { added: false, threadId: pending.thread_id as string, customers: [] as string[] }; }
    }
    let threadId: string | null = null;
    const ids = [...h.references, ...(h.inReplyTo ? [h.inReplyTo] : [])];
    if (ids.length) {
      const hit = (await rec.find('messages', { mailbox_id: m.id as string, message_id: { in: ids } }, { limit: 1 }))[0];
      if (hit) threadId = hit.thread_id as string;
    }
    if (!threadId && h.messageId) {   // the same message already seen in another folder
      const same = (await rec.find('messages', { mailbox_id: m.id as string, message_id: h.messageId }, { limit: 1 }))[0];
      if (same) threadId = same.thread_id as string;
    }
    const people = [h.from, ...h.to, ...h.cc].filter((a): a is Addr => !!a).map((a) => a.address).filter((a) => a !== own);
    const linked = [...new Set(people.flatMap((p) => byEmail.get(p) ?? []))];
    const outgoing = sent || h.from?.address === own;
    const at = now();
    if (threadId) {
      const t = (await rec.get('threads', threadId, { forUpdate: true }))!;
      const newer = h.date.getTime() >= new Date(t.last_date as Date).getTime();
      await rec.update('threads', { id: threadId }, {
        message_count: { inc: 1 }, unread_count: { inc: !outgoing && !h.seen ? 1 : 0 },
        folders: [...new Set([...arr<string>(t.folders), folder])], participants: [...new Set([...arr<string>(t.participants), ...people])].slice(0, 50),
        customer_ids: [...new Set([...arr<string>(t.customer_ids), ...linked])],
        ...(newer ? { last_date: h.date, snippet: h.snippet, last_from: h.from?.name || h.from?.address || null } : {}), updated_at: at
      });
    } else {
      threadId = uuidv7();
      await rec.insert('threads', { id: threadId, mailbox_id: m.id as string, subject: norm(h.subject) || '(no subject)', last_date: h.date, message_count: 1, unread_count: !outgoing && !h.seen ? 1 : 0,
        folders: [folder], participants: [...new Set(people)].slice(0, 50), customer_ids: linked, assigned_user_id: null, private: false, starred: h.flagged, labels: [],
        snippet: h.snippet, last_from: h.from?.name || h.from?.address || null, created_at: at, updated_at: at });
    }
    await rec.insert('messages', { id: uuidv7(), mailbox_id: m.id as string, folder, uid: h.uid, message_id: h.messageId, thread_id: threadId, in_reply_to: h.inReplyTo, refs: h.references,
      from_addr: h.from?.address ?? null, from_name: h.from?.name ?? null, to_addrs: h.to, cc_addrs: h.cc, subject: h.subject || '(no subject)', date: h.date,
      seen: outgoing || h.seen, flagged: h.flagged, snippet: h.snippet, attachments: h.attachments, outgoing, created_at: at });
    return { added: true, threadId, customers: linked };
  }

  async function sendDue(tid: string, m: Row) {
    const store = await stores.forTenant(tid);
    const due = await store.records(({ rec }) => rec.claim('scheduled', { status: 'pending', send_at: { lte: now() } }, { orderBy: [['send_at', 'asc']], limit: 20 }));
    let sent = 0;
    for (const d of due) {
      const p = (typeof d.payload === 'string' ? JSON.parse(d.payload) : d.payload) as SendInput & { userId?: string };
      try {
        await deliver(tid, m, p, p.userId ?? null);
        await store.records(({ rec }) => rec.update('scheduled', { id: d.id as string }, { status: 'sent', sent_at: now(), payload: {} }));
        sent++;
      } catch (e) {
        await store.records(({ rec }) => rec.update('scheduled', { id: d.id as string }, { status: 'failed', error: e instanceof HttpError ? e.message : serverReason(e) }));
      }
    }
    return sent;
  }

  // ------------------------------------------------------------ sending
  type SendInput = z.infer<typeof sendBody>;
  async function deliver(tid: string, m: Row, b: SendInput, userId: string | null, attachments: { filename: string; content: Buffer; contentType?: string }[] = [], headers?: Record<string, string>) {
    const store = await stores.forTenant(tid);
    let inReplyTo: string | null = null; let references: string[] = []; let threadId = b.threadId ?? null;
    if (b.replyTo) {
      const orig = await store.records(({ rec }) => rec.get('messages', b.replyTo!));
      if (!orig) throw new HttpError(404, 'not_found', 'Message not found');
      inReplyTo = (orig.message_id as string | null) ?? null;
      references = [...arr<string>(orig.refs), ...(inReplyTo ? [inReplyTo] : [])].slice(-30);
      threadId = orig.thread_id as string;
    }
    const from = { address: String(m.email), name: (m.display_name as string | null) ?? '' };
    const text = m.signature ? `${b.text}\n\n-- \n${m.signature}` : b.text;
    const domain = String(m.email).split('@')[1] ?? 'one.local';
    const { raw, messageId } = await compose({ from, to: b.to, cc: b.cc, bcc: b.bcc, subject: b.subject, text, html: b.html ? `${b.html}${m.signature ? `<br><br>-- <br>${textToHtml(String(m.signature))}` : ''}` : undefined, inReplyTo, references, attachments, headers }, domain);
    const a = await account(tid, m);
    try { await driver.send(a, raw, { from: from.address, to: [...b.to, ...b.cc, ...b.bcc].map((x) => x.address) }); }
    catch (e) { throw new HttpError(502, 'send_failed', `The mail server did not send it (${serverReason(e)}).`); }
    // a copy in Sent, unless the server keeps one itself (Gmail, Office 365) — never twice
    const sentFolder = await store.records(async ({ rec }) => (await rec.find('folders', { mailbox_id: m.id as string, special_use: '\\Sent' }, { limit: 1 }))[0]?.path as string | undefined);
    if (sentFolder && !serverSavesSent(String(m.smtp_host))) await onServer(tid, m, (s) => s.append(sentFolder, raw, ['\\Seen'])).catch(() => {});
    // into the index right away (the server's copy in Sent replaces this row when it is read)
    const cust = await customers(tid);
    const h: HeaderMsg = { uid: 0, messageId, inReplyTo, references, from, to: b.to, cc: b.cc, subject: b.subject, date: now(), seen: true, flagged: false,
      snippet: b.text.replace(/\s+/g, ' ').trim().slice(0, 200), attachments: attachments.map((x, i) => ({ part: String(i + 2), filename: x.filename, size: x.content.length, type: x.contentType ?? 'application/octet-stream' })) };
    const r = await store.records(async ({ rec }) => {
      // mail sent from One gets its own negative uids in the "(sent)" index folder (the server's copy has a real uid);
      // they count down from -1, so they always fit an int column (a timestamp did not, on Postgres / MySQL)
      const lowest = (await rec.find('messages', { mailbox_id: m.id as string, folder: '(sent)' }, { orderBy: [['uid', 'asc']], limit: 1 }))[0]?.uid as number | undefined;
      h.uid = Math.min(-1, (lowest ?? 0) - 1);
      const out = await indexMessage(rec, m, '(sent)', true, h, cust.byEmail);
      // a reply joins its thread even when the original had no message id to match
      if (threadId && out.threadId && out.threadId !== threadId) {
        await rec.update('messages', { thread_id: out.threadId }, { thread_id: threadId });
        await rec.delete('threads', { id: out.threadId });
        await rec.update('threads', { id: threadId }, { message_count: { inc: 1 }, last_date: h.date, snippet: h.snippet, last_from: from.name || from.address, folders: [...new Set([...arr<string>((await rec.get('threads', threadId))?.folders), '(sent)'])], updated_at: now() });
        return { ...out, threadId };
      }
      return out;
    });
    void userId;
    return { messageId, threadId: r.threadId };
  }

  // ------------------------------------------------------------ who may see what
  const ctxOf = (req: FastifyRequest): TenantContext => req.ctx;
  const visibleThread = async (req: FastifyRequest, id: string) => {
    const t = await (await req.store()).records(({ rec }) => rec.get('threads', id));
    if (!t || !seesThread(ctxOf(req), t, (await customers(req.ctx.tenantId)).owners)) throw new HttpError(404, 'not_found', 'Mail not found');
    return t;
  };
  const threadView = (t: Row, names: Map<string, string>) => ({
    id: t.id, subject: t.subject, lastDate: t.last_date, messageCount: t.message_count, unread: Number(t.unread_count ?? 0), folders: arr<string>(t.folders),
    participants: arr<string>(t.participants), customers: arr<string>(t.customer_ids).map((id) => ({ id, name: names.get(id) ?? null })), assignedUserId: t.assigned_user_id ?? null,
    private: !!t.private, starred: !!t.starred, labels: arr<string>(t.labels), snippet: t.snippet, lastFrom: t.last_from,
    lead: t.lead_id ? { id: t.lead_id, name: t.lead_name ?? null } : null
  });

  // ------------------------------------------------------------ template values from the CRM, for one customer
  async function values(ctx: TenantContext, b: { customerId: string; orderId?: string; invoiceId?: string }, need: string[]) {
    const tid = ctx.tenantId;
    const c = await core.customers.get(tid, b.customerId, { asUser: ctx.userId ?? null }).catch(() => null);
    if (!c) throw new HttpError(404, 'not_found', 'Customer not found');
    const v: Record<string, string> = { 'customer.name': c.business_name, 'customer.code': c.code };
    if (need.includes('business.name')) { const w = await core.workspace.get(tid).catch(() => null) as { name?: string; displayName?: string; legalName?: string } | null; v['business.name'] = w?.displayName ?? w?.name ?? w?.legalName ?? ''; }
    const uid = ctx.userId ?? undefined;
    if (need.some((f) => f.startsWith('order.'))) {
      const rows = await core.call<{ data: { id: string; order_no: string; status: string; total: string }[] }>('inventory', '/recent_orders', { tenantId: tid, method: 'POST', userId: uid, body: { customerId: b.customerId, limit: 50 } }).then((r) => r.data, () => []);
      const ord = b.orderId ? rows.find((x) => x.id === b.orderId) : rows[0];
      if (ord) Object.assign(v, { 'order.number': ord.order_no, 'order.status': ord.status.replace(/_/g, ' '), 'order.total': money(ord.total) });
    }
    let invoiceId = b.invoiceId;
    if (need.some((f) => f.startsWith('invoice.') || f === 'pay_link')) {
      const rows = await core.call<{ data: { id: string; invoice_no: string; status: string; total: string; due: string; due_date: string | null }[] }>('inventory', '/list_invoices', { tenantId: tid, method: 'POST', userId: uid, body: { customerId: b.customerId, limit: 100 } }).then((r) => r.data, () => []);
      const inv = b.invoiceId ? rows.find((x) => x.id === b.invoiceId) : (rows.find((x) => ['issued', 'partially_paid'].includes(x.status)) ?? rows[0]);
      if (inv) { invoiceId = inv.id; Object.assign(v, { 'invoice.number': inv.invoice_no, 'invoice.total': money(inv.total), 'invoice.due': money(inv.due), 'invoice.due_date': dateText(inv.due_date) }); }
    }
    if (need.includes('pay_link') && invoiceId && (ctx.perms.includes('*') || ctx.perms.includes('payment.record'))) {
      const r = await core.call<{ url: string }>('payments', '/pay_link', { tenantId: tid, method: 'POST', userId: uid, body: { invoiceId } }).catch(() => null);
      if (r?.url) v.pay_link = r.url;
    }
    return { customer: { id: c.id, name: c.business_name, email: c.email }, values: v };
  }

  // ------------------------------------------------------------ AI (the AI app, with the person's own key and scope)
  const ai = <T>(req: FastifyRequest, body: Record<string, unknown>) => {
    requirePerm(req.ctx, 'ai.use');
    return core.call<T>('ai', '/email_assist', { tenantId: req.ctx.tenantId, method: 'POST', userId: req.ctx.userId ?? undefined, body })
      .catch((e) => { if (e instanceof HttpError) throw e; throw new HttpError(502, 'ai_unavailable', 'The AI assistant did not answer. Is it added and connected (App Store → AI assistant)?'); });
  };
  /** The thread as plain text for the AI (newest last, each message cut short): only what the person may see. */
  async function threadText(req: FastifyRequest, t: Row, m: Row, maxMsgs = 6) {
    const msgs = await (await req.store()).records(({ rec }) => rec.find('messages', { thread_id: t.id as string }, { orderBy: [['date', 'desc']], limit: maxMsgs }));
    const out: { from: string; date: string; text: string }[] = [];
    for (const x of msgs.reverse()) {
      let text = String(x.snippet ?? '');
      if (Number(x.uid) > 0) {
        const raw = await onServer(req.ctx.tenantId, m, (s) => s.source(x.folder as string, Number(x.uid))).catch(() => null);
        if (raw) { try { text = ((await simpleParser(raw)).text ?? text).slice(0, 4000); } catch { /* keep the snippet */ } }
      }
      out.push({ from: `${x.from_name ?? ''} <${x.from_addr ?? ''}>`.trim(), date: new Date(x.date as Date).toISOString(), text });
    }
    return out;
  }

  // ------------------------------------------------------------ request bodies
  const connectBody = z.object({
    provider: z.string().refine((k) => !!presetOf(k), 'Unknown provider'),
    email, displayName: z.string().trim().max(120).optional(), username: z.string().trim().max(254).optional(),
    password: z.string().min(4).max(500),
    imapHost: z.string().trim().max(253).optional(), imapPort: z.coerce.number().int().optional(),
    smtpHost: z.string().trim().max(253).optional(), smtpPort: z.coerce.number().int().optional()
  }).strict();
  const sendBody = z.object({
    to: z.array(addr).min(1).max(50), cc: addrList, bcc: addrList,
    subject: z.string().trim().max(250).default(''), text: z.string().max(100_000).default(''), html: z.string().max(300_000).optional(),
    threadId: uuid.optional(), replyTo: uuid.optional(),
    attachments: z.array(z.object({ filename: z.string().trim().min(1).max(200), contentBase64: z.string().max(6_000_000), contentType: z.string().max(100).optional() })).max(10).default([]),
    sendAt: z.coerce.date().optional()
  }).strict();
  const templateBody = z.object({ name: z.string().trim().min(2).max(80), subject: z.string().trim().max(250).default(''), body: z.string().trim().min(1).max(20_000) }).strict();

  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores, logger: o.logger, uiDir: UI_DIR,
    api: {
      // N15 onboarding: is the business's mailbox connected? (core asks, for the setup checklist; a yes/no only)
      setup: async (req) => {
        if (req.ctx.caller === 'user') throw new HttpError(403, 'forbidden', 'Only the platform asks for this.');
        return (await req.store()).records(async ({ rec }) => ({ mailbox: (await rec.count('mailboxes', {})) > 0 }));
      },
      // the Leads app (for a lead the person sees, checked there): the lead's mail threads + templates, filling a template, sending
      lead_threads: async (req) => {
        const b = z.object({ email: z.string().trim().toLowerCase().email().max(254), leadId: uuid, leadName: z.string().trim().min(1).max(200) }).strict().parse(req.body);
        const store = await req.store();
        const m = await store.records(({ rec }) => mailboxOf(rec));
        if (!m) return { connected: false };
        const ownerOnly = !!req.ctx.userId && !switchOn(req.ctx, 'email_private');   // private threads: only with that switch (the owner always)
        const out = await store.records(async ({ rec }) => {
          const rows = (await rec.find('threads', { mailbox_id: m.id as string }, { orderBy: [['last_date', 'desc']], limit: 5000 })).filter((t) => arr<string>(t.participants).includes(b.email));
          for (const t of rows) if (t.lead_id !== b.leadId || t.lead_name !== b.leadName) await rec.update('threads', { id: t.id as string }, { lead_id: b.leadId, lead_name: b.leadName });
          return rows.filter((t) => !(t.private && ownerOnly)).slice(0, 50).map((t) => ({ ...threadView({ ...t, lead_id: b.leadId, lead_name: b.leadName }, new Map()), messages: [] as unknown[] }));
        });
        // the newest messages of the newest threads (header lines, for the lead's timeline)
        const ids = out.slice(0, 10).map((t) => t.id as string);
        const msgs = ids.length ? await store.records(({ rec }) => rec.find('messages', { thread_id: { in: ids } }, { orderBy: [['date', 'desc']], limit: 100 })) : [];
        for (const t of out) t.messages = msgs.filter((x) => x.thread_id === t.id).map((x) => ({ id: x.id, messageId: x.message_id ?? null, from: x.from_addr, fromName: x.from_name, subject: x.subject, date: x.date, snippet: x.snippet, outgoing: !!x.outgoing }));
        const tpl = await store.records(({ rec }) => rec.find('templates', {}, { orderBy: [['name', 'asc']], limit: 200 }));
        return { connected: true, mailbox: m.email, threads: out, templates: tpl.map((t) => ({ id: t.id, name: t.name, subject: t.subject, body: t.body, variables: variablesIn(String(t.subject), String(t.body)) })) };
      },
      lead_fill: async (req) => {
        const b = z.object({ templateId: uuid, values: z.record(z.string().max(40), z.string().max(1000)).default({}) }).strict().parse(req.body);
        const t = await (await req.store()).records(({ rec }) => rec.get('templates', b.templateId));
        if (!t) throw new HttpError(404, 'not_found', 'Template not found');
        const v = { ...b.values };
        if (variablesIn(String(t.subject), String(t.body)).includes('business.name') && !v['business.name']) {
          const w = await core.workspace.get(req.ctx.tenantId).catch(() => null) as { name?: string; displayName?: string; legalName?: string } | null;
          v['business.name'] = w?.displayName ?? w?.name ?? w?.legalName ?? '';
        }
        return { subject: fill(String(t.subject), v), body: fill(String(t.body), v), missing: missingIn(v, String(t.subject), String(t.body)) };
      },
      lead_send: async (req) => {
        if (req.ctx.userId && !can(req.ctx, 'email.send')) throw new HttpError(403, 'forbidden', 'Needs permission email.send');
        const b = z.object({ to: addr, leadId: uuid, leadName: z.string().trim().min(1).max(200), subject: z.string().trim().max(250).default(''), text: z.string().max(100_000),
          threadId: uuid.optional(), replyTo: uuid.optional() }).strict().parse(req.body);
        if (!b.text.trim()) throw new HttpError(400, 'empty', 'Write something first.');
        const store = await req.store();
        const m = await store.records(({ rec }) => mailboxOf(rec));
        if (!m) throw new HttpError(422, 'no_mailbox', 'Connect your business mailbox first (Email app).');
        const r = await deliver(req.ctx.tenantId, m, { to: [b.to], cc: [], bcc: [], subject: b.subject, text: b.text, threadId: b.threadId, replyTo: b.replyTo, attachments: [] }, req.ctx.userId ?? null);
        if (r.threadId) await store.records(({ rec }) => rec.update('threads', { id: r.threadId as string }, { lead_id: b.leadId, lead_name: b.leadName }));
        return { sent: true, ...r };
      },
      // the Helpdesk app (N10, for a ticket the person sees — checked there): the customer's mail threads, sending a reply
      ticket_threads: async (req) => {
        const b = z.object({ email: z.string().trim().toLowerCase().email().max(254) }).strict().parse(req.body);
        const store = await req.store();
        const m = await store.records(({ rec }) => mailboxOf(rec));
        if (!m) return { connected: false };
        const ownerOnly = !!req.ctx.userId && !switchOn(req.ctx, 'email_private');
        const out = await store.records(async ({ rec }) => (await rec.find('threads', { mailbox_id: m.id as string }, { orderBy: [['last_date', 'desc']], limit: 5000 }))
          .filter((t) => arr<string>(t.participants).includes(b.email) && !(t.private && ownerOnly)).slice(0, 20).map((t) => ({ ...threadView(t, new Map()), messages: [] as unknown[] })));
        const ids = out.slice(0, 10).map((t) => t.id as string);
        const msgs = ids.length ? await store.records(({ rec }) => rec.find('messages', { thread_id: { in: ids } }, { orderBy: [['date', 'desc']], limit: 100 })) : [];
        for (const t of out) t.messages = msgs.filter((x) => x.thread_id === t.id).map((x) => ({ id: x.id, from: x.from_addr, fromName: x.from_name, subject: x.subject, date: x.date, snippet: x.snippet, outgoing: !!x.outgoing }));
        const tpl = await store.records(({ rec }) => rec.find('templates', {}, { orderBy: [['name', 'asc']], limit: 200 }));
        return { connected: true, mailbox: m.email, threads: out, templates: tpl.map((t) => ({ id: t.id, name: t.name, subject: t.subject, body: t.body, variables: variablesIn(String(t.subject), String(t.body)) })) };
      },
      ticket_send: async (req) => {
        if (req.ctx.userId && !can(req.ctx, 'email.send')) throw new HttpError(403, 'forbidden', 'Needs permission email.send');
        const b = z.object({ to: addr, subject: z.string().trim().max(250).default(''), text: z.string().max(100_000), threadId: uuid.optional(), replyTo: uuid.optional() }).strict().parse(req.body);
        if (!b.text.trim()) throw new HttpError(400, 'empty', 'Write something first.');
        const store = await req.store();
        const m = await store.records(({ rec }) => mailboxOf(rec));
        if (!m) throw new HttpError(422, 'no_mailbox', 'Connect your business mailbox first (Email app).');
        const r = await deliver(req.ctx.tenantId, m, { to: [b.to], cc: [], bcc: [], subject: b.subject, text: b.text, threadId: b.threadId, replyTo: b.replyTo, attachments: [] }, req.ctx.userId ?? null);
        return { sent: true, ...r };
      },
      // the Marketing app (N5): one campaign mail to one person, from the business mailbox, with a one-click unsubscribe
      // (List-Unsubscribe + List-Unsubscribe-Post, RFC 8058) and the unsubscribe link at the end of the text
      mkt_send: async (req) => {
        const b = z.object({ to: addr, subject: z.string().trim().min(1).max(250), text: z.string().trim().min(1).max(50_000), unsubscribeUrl: z.string().url().max(500) }).strict().parse(req.body);
        const store = await req.store();
        const m = await store.records(({ rec }) => mailboxOf(rec));
        if (!m) throw new HttpError(422, 'no_mailbox', 'Connect your business mailbox first (Email app).');
        const text = `${b.text}\n\n--\nDo not want these emails? Unsubscribe: ${b.unsubscribeUrl}`;
        const r = await deliver(req.ctx.tenantId, m, { to: [b.to], cc: [], bcc: [], subject: b.subject, text, attachments: [] }, req.ctx.userId ?? null, [],
          { 'List-Unsubscribe': `<${b.unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click', Precedence: 'bulk' });
        return { sent: true, ...r };
      },
      mkt_status: async (req) => {
        const m = await (await req.store()).records(({ rec }) => mailboxOf(rec));
        return { connected: !!m, mailbox: m?.email ?? null };
      },
      // core's worker: new mail and due scheduled mail, for one business
      sync: async (req) => {
        const m = await (await req.store()).records(({ rec }) => mailboxOf(rec));
        if (!m) return { mailbox: false };
        const r = await syncMailbox(req.ctx.tenantId, m);
        const sent = await sendDue(req.ctx.tenantId, m);
        return { ...r, scheduledSent: sent };
      }
    },
    routes: (app) => {
      // ------------------------------------------------------------ the mailbox
      app.get('/presets', async (req) => { requirePerm(req.ctx, 'email.read'); return { data: PRESETS, firstSyncDays: FIRST_SYNC_DAYS }; });
      app.get('/mailbox', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const m = await (await req.store()).records(({ rec }) => mailboxOf(rec));
        if (!m) return { connected: false, canManage: can(req.ctx, 'email.manage') };
        return { connected: true, canManage: can(req.ctx, 'email.manage'), seesAll: seesAll(req.ctx), id: m.id, email: m.email, displayName: m.display_name, provider: m.provider,
          imapHost: m.imap_host, imapPort: m.imap_port, smtpHost: m.smtp_host, smtpPort: m.smtp_port, username: can(req.ctx, 'email.manage') ? m.username : undefined,
          signature: m.signature, status: m.status, lastError: m.last_error, lastSyncAt: m.last_sync_at, syncSince: m.sync_since };
      });
      app.post('/mailbox', async (req, reply) => {
        requirePerm(req.ctx, 'email.manage');
        const b = connectBody.parse(req.body);
        const p = presetOf(b.provider)!;
        const imapHost = (b.provider === 'other' ? b.imapHost : p.imap.host) ?? ''; const smtpHost = (b.provider === 'other' ? b.smtpHost : p.smtp.host) ?? '';
        const imapPort = b.provider === 'other' ? b.imapPort ?? 993 : p.imap.port; const smtpPort = b.provider === 'other' ? b.smtpPort ?? 465 : p.smtp.port;
        let a: MailAccount;
        try { a = { imap: await checkMailHost(imapHost, imapPort, 'imap', lookup), smtp: await checkMailHost(smtpHost, smtpPort, 'smtp', lookup), user: b.username || b.email, pass: b.password }; }
        catch (e) { throw new HttpError(400, 'bad_server', (e as Error).message); }
        // both directions are tried before anything is saved
        try { const s = await driver.open(a); try { await s.folders(); } finally { await s.close().catch(() => {}); } }
        catch (e) { throw new HttpError(400, 'imap_failed', `Reading (IMAP) did not work: ${serverReason(e)}. ${p.help}`); }
        try { await driver.verifySmtp(a); }
        catch (e) { throw new HttpError(400, 'smtp_failed', `Sending (SMTP) did not work: ${serverReason(e)}. ${p.help}`); }
        const store = await req.store();
        const existing = await store.records(({ rec }) => mailboxOf(rec));
        const id = (existing?.id as string | undefined) ?? uuidv7();
        const sealed = await core.vault.seal(req.ctx.tenantId, `mbx:${id}`, b.password);
        const at = now();
        await store.records(async ({ rec }) => {
          const row = { email: b.email, display_name: b.displayName ?? null, provider: b.provider, imap_host: a.imap.host, imap_port: imapPort, smtp_host: a.smtp.host, smtp_port: smtpPort,
            username: b.username || b.email, secret_sealed: sealed, status: 'connected', last_error: null, updated_at: at };
          if (existing) {
            const changed = String(existing.email) !== b.email || existing.imap_host !== a.imap.host;
            if (changed) { for (const t of ['messages', 'threads', 'folders'] as const) await rec.delete(t, { mailbox_id: id }); }
            await rec.update('mailboxes', { id }, { ...row, ...(changed ? { last_sync_at: null, sync_since: new Date(at.getTime() - FIRST_SYNC_DAYS * 86_400_000) } : {}) });
          } else {
            await rec.insert('mailboxes', { id, ...row, owner_user_id: null, signature: null, sync_since: new Date(at.getTime() - FIRST_SYNC_DAYS * 86_400_000), last_sync_at: null, created_by: req.ctx.userId ?? null, created_at: at });
          }
        });
        dropSession(req.ctx.tenantId, id);
        const m = (await store.records(({ rec }) => rec.get('mailboxes', id)))!;
        void syncMailbox(req.ctx.tenantId, m, { force: true }).catch(() => {});   // the first read starts now; the screen refreshes
        return reply.code(existing ? 200 : 201).send({ connected: true, id, email: b.email });
      });
      app.patch('/mailbox', async (req) => {
        requirePerm(req.ctx, 'email.manage');
        const b = z.object({ signature: z.string().max(2000).nullable().optional(), displayName: z.string().trim().max(120).nullable().optional() }).strict().parse(req.body);
        const m = await needMailbox(req);
        await (await req.store()).records(({ rec }) => rec.update('mailboxes', { id: m.id as string }, {
          ...(b.signature !== undefined ? { signature: b.signature?.trim() || null } : {}), ...(b.displayName !== undefined ? { display_name: b.displayName || null } : {}), updated_at: now() }));
        return { ok: true };
      });
      app.delete('/mailbox', async (req) => {
        requirePerm(req.ctx, 'email.manage');
        const m = await needMailbox(req);
        dropSession(req.ctx.tenantId, m.id);
        await (await req.store()).records(async ({ rec }) => {
          for (const t of ['messages', 'threads', 'folders'] as const) await rec.delete(t, { mailbox_id: m.id as string });
          await rec.update('scheduled', { mailbox_id: m.id as string, status: 'pending' }, { status: 'cancelled' });
          await rec.delete('mailboxes', { id: m.id as string });
        });
        return { ok: true, note: 'Disconnected. Your mail is still on your mail server; One kept only a list of it, now removed.' };
      });
      app.post('/mailbox/sync', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const m = await needMailbox(req);
        const r = await syncMailbox(req.ctx.tenantId, m, { force: true });
        if ('error' in r && r.error) throw new HttpError(502, 'mail_server', `Could not read the mailbox: ${r.error}`);
        return r;
      });

      // ------------------------------------------------------------ reading
      app.get('/folders', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const m = await needMailbox(req);
        const rows = await (await req.store()).records(({ rec }) => rec.find('folders', { mailbox_id: m.id as string }));
        const order = ['\\Inbox', '\\Sent', '\\Drafts', '\\Archive', '\\Junk', '\\Trash'];
        const all = seesAll(req.ctx);
        return { data: rows.sort((a, b) => ((order.indexOf(a.special_use as string) + 1 || 99) - (order.indexOf(b.special_use as string) + 1 || 99)) || String(a.name).localeCompare(String(b.name)))
          .map((f) => ({ path: f.path, name: f.name, specialUse: f.special_use, unread: all ? f.unread : null, total: all ? f.total : null })) };
      });
      app.get('/threads', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const q = z.object({ folder: z.string().max(200).default('INBOX'), q: z.string().trim().max(100).optional(), customerId: uuid.optional(), unread: z.coerce.boolean().optional(),
          starred: z.coerce.boolean().optional(), label: z.string().max(40).optional(), page: z.coerce.number().int().min(1).max(500).default(1), size: z.coerce.number().int().min(5).max(100).default(30) }).parse(req.query);
        const m = await needMailbox(req);
        const cust = await customers(req.ctx.tenantId);
        const store = await req.store();
        const rows = await store.records(({ rec }) => rec.find('threads', { mailbox_id: m.id as string }, { orderBy: [['last_date', 'desc']], limit: 5000 }));
        const sentPath = (await store.records(({ rec }) => rec.find('folders', { mailbox_id: m.id as string, special_use: '\\Sent' }, { limit: 1 })))[0]?.path as string | undefined;
        const s = q.q?.toLowerCase();
        // a search or a customer's mail looks in every folder; otherwise the folder (mail sent from One counts as Sent)
        const inFolder = (t: Row) => q.customerId || s ? true : arr<string>(t.folders).includes(q.folder) || (q.folder === sentPath && arr<string>(t.folders).includes('(sent)'));
        const list = rows.filter((t) => seesThread(req.ctx, t, cust.owners))
          .filter((t) => (q.customerId ? arr<string>(t.customer_ids).includes(q.customerId) : true))
          .filter(inFolder)
          .filter((t) => (q.unread ? Number(t.unread_count) > 0 : true)).filter((t) => (q.starred ? !!t.starred : true)).filter((t) => (q.label ? arr<string>(t.labels).includes(q.label) : true))
          .filter((t) => !s || [t.subject, t.snippet, t.last_from, ...arr<string>(t.participants), ...arr<string>(t.customer_ids).map((c) => cust.names.get(c) ?? '')].some((x) => String(x ?? '').toLowerCase().includes(s)));
        const start = (q.page - 1) * q.size;
        return { data: list.slice(start, start + q.size).map((t) => threadView(t, cust.names)), total: list.length, page: q.page, size: q.size };
      });
      app.get('/threads/:id', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const t = await visibleThread(req, id);
        const cust = await customers(req.ctx.tenantId);
        const msgs = await (await req.store()).records(({ rec }) => rec.find('messages', { thread_id: id }, { orderBy: [['date', 'asc']] }));
        const seen = new Set<string>();
        const unique = msgs.filter((x) => { const k = (x.message_id as string | null) ?? String(x.id); if (seen.has(k)) return false; seen.add(k); return true; });
        return { thread: threadView(t, cust.names), messages: unique.map((x) => ({ id: x.id, from: { address: x.from_addr, name: x.from_name }, to: arr(x.to_addrs), cc: arr(x.cc_addrs), subject: x.subject,
          date: x.date, seen: x.seen, flagged: x.flagged, snippet: x.snippet, attachments: arr(x.attachments), outgoing: !!x.outgoing, folder: x.folder })) };
      });
      // N4: a lead from this mail (the Leads app, source "Email" switched on there): the first incoming sender, subject, text
      app.post('/threads/:id/lead', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const { id } = z.object({ id: uuid }).parse(req.params);
        await visibleThread(req, id);
        const msgs = await (await req.store()).records(({ rec }) => rec.find('messages', { thread_id: id }, { orderBy: [['date', 'asc']] }));
        const first = msgs.find((x) => !x.outgoing) ?? msgs[0];
        if (!first) throw new HttpError(404, 'not_found', 'Mail not found');
        return core.call<{ lead: { id: string; number: string }; duplicate: boolean }>('leads', '/from_email', { tenantId: req.ctx.tenantId, method: 'POST', userId: req.ctx.userId ?? undefined,
          body: { from: { address: String(first.from_addr ?? ''), name: String(first.from_name ?? '') }, subject: String(first.subject ?? ''), text: String(first.snippet ?? ''), threadId: id } })
          .catch((e: unknown) => { const m = e instanceof Error ? e.message : ''; if (/app_not_subscribed/.test(m)) throw new HttpError(409, 'no_leads_app', 'Add the Leads app first (App Store → Leads).'); throw e; });
      });
      // N10: a Helpdesk ticket from this mail (the person who presses it; their rights go along)
      app.post('/threads/:id/ticket', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const { id } = z.object({ id: uuid }).parse(req.params);
        await visibleThread(req, id);
        const msgs = await (await req.store()).records(({ rec }) => rec.find('messages', { thread_id: id }, { orderBy: [['date', 'asc']] }));
        const first = msgs.find((x) => !x.outgoing) ?? msgs[0];
        if (!first) throw new HttpError(404, 'not_found', 'Mail not found');
        return core.call<{ ticket: { id: string; number: string }; existing: boolean }>('helpdesk', '/from_email', { tenantId: req.ctx.tenantId, method: 'POST', userId: req.ctx.userId ?? undefined,
          body: { from: { address: String(first.from_addr ?? ''), name: String(first.from_name ?? '') }, subject: String(first.subject ?? ''), text: String(first.snippet ?? ''), threadId: id } })
          .catch((e: unknown) => { const m = e instanceof Error ? e.message : ''; if (/app_not_subscribed/.test(m)) throw new HttpError(409, 'no_helpdesk_app', 'Add the Helpdesk app first (App Store → Helpdesk).'); throw e; });
      });
      // the full message, from the mail server (not kept in One); HTML made safe; marked read
      app.get('/messages/:id/body', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const q = z.object({ images: z.coerce.boolean().default(false) }).parse(req.query);
        const store = await req.store();
        const x = await store.records(({ rec }) => rec.get('messages', id));
        if (!x) throw new HttpError(404, 'not_found', 'Mail not found');
        await visibleThread(req, x.thread_id as string);
        const m = await needMailbox(req);
        if (Number(x.uid) <= 0) return { html: textToHtml(String(x.snippet ?? '')), text: x.snippet, blockedImages: 0, attachments: arr(x.attachments), note: 'Sent from One; the full copy appears after the next refresh.' };
        const raw = await onServer(req.ctx.tenantId, m, (s) => s.source(x.folder as string, Number(x.uid)));
        if (!raw) throw new HttpError(404, 'gone', 'This mail is no longer on the mail server (moved or deleted there).');
        const p = await simpleParser(raw);
        const cids = new Map((p.attachments ?? []).filter((a) => a.cid && /^image\//.test(a.contentType) && a.size < 2_000_000).map((a) => [a.cid!, `data:${a.contentType};base64,${a.content.toString('base64')}`]));
        const body = p.html ? safeHtml(p.html, { showImages: q.images, cid: (c) => cids.get(c) ?? null }) : { html: textToHtml(p.text ?? ''), blockedImages: 0 };
        if (!x.seen) {
          await onServer(req.ctx.tenantId, m, (s) => s.flags(x.folder as string, [Number(x.uid)], ['\\Seen'], [])).catch(() => {});
          await store.records(async ({ rec }) => {
            await rec.update('messages', { id }, { seen: true });
            const t = await rec.get('threads', x.thread_id as string);
            if (t && Number(t.unread_count) > 0) await rec.update('threads', { id: t.id as string }, { unread_count: { inc: -1 } });
          });
        }
        return { html: body.html, text: (p.text ?? '').slice(0, 200_000), blockedImages: body.blockedImages, attachments: arr(x.attachments) };
      });
      // an attachment, from the mail server (the shell's crm.open downloads it with the person's login)
      app.get('/messages/:id/attachments/:part', async (req, reply) => {
        requirePerm(req.ctx, 'email.read');
        const { id, part } = z.object({ id: uuid, part: z.string().regex(/^\d+(\.\d+)*$/) }).parse(req.params);
        const x = await (await req.store()).records(({ rec }) => rec.get('messages', id));
        if (!x || Number(x.uid) <= 0) throw new HttpError(404, 'not_found', 'Attachment not found');
        await visibleThread(req, x.thread_id as string);
        const meta = arr<{ part: string; filename: string; type: string }>(x.attachments).find((a) => a.part === part);
        if (!meta) throw new HttpError(404, 'not_found', 'Attachment not found');
        const m = await needMailbox(req);
        const f = await onServer(req.ctx.tenantId, m, (s) => s.part(x.folder as string, Number(x.uid), part));
        if (!f) throw new HttpError(404, 'gone', 'This attachment is no longer on the mail server.');
        const name = (f.filename ?? meta.filename).replace(/[^\w.\- ()]/g, '_').slice(0, 150) || 'attachment';
        return reply.type(/^[\w.+-]+\/[\w.+-]+$/.test(f.type) ? f.type : 'application/octet-stream').header('content-disposition', `attachment; filename="${name}"`).header('x-content-type-options', 'nosniff').send(f.content);
      });
      // search: the index (subject, people, customers, snippet) — and, for those who see the whole mailbox, the server (body text)
      app.get('/search', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const q = z.object({ q: z.string().trim().min(2).max(100) }).parse(req.query);
        const m = await needMailbox(req);
        const cust = await customers(req.ctx.tenantId);
        const store = await req.store();
        const s = q.q.toLowerCase();
        const threads = await store.records(({ rec }) => rec.find('threads', { mailbox_id: m.id as string }, { orderBy: [['last_date', 'desc']], limit: 5000 }));
        const ids = new Set(threads.filter((t) => [t.subject, t.snippet, t.last_from, ...arr<string>(t.participants), ...arr<string>(t.customer_ids).map((c) => cust.names.get(c) ?? '')].some((x) => String(x ?? '').toLowerCase().includes(s))).map((t) => t.id as string));
        const inbox = (await store.records(({ rec }) => rec.find('folders', { mailbox_id: m.id as string, special_use: '\\Inbox' })))[0];
        if (inbox) {
          const uids = await onServer(req.ctx.tenantId, m, (srv) => srv.search(inbox.path as string, q.q)).catch(() => [] as number[]);
          if (uids.length) for (const x of await store.records(({ rec }) => rec.find('messages', { mailbox_id: m.id as string, folder: inbox.path as string, uid: { in: uids.slice(-500) } }))) ids.add(x.thread_id as string);
        }
        const list = threads.filter((t) => ids.has(t.id as string) && seesThread(req.ctx, t, cust.owners)).slice(0, 100);
        return { data: list.map((t) => threadView(t, cust.names)) };
      });

      // ------------------------------------------------------------ changing threads
      app.post('/threads/:id/actions', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ action: z.enum(['read', 'unread', 'star', 'unstar', 'archive', 'trash', 'spam', 'inbox', 'move']), folder: z.string().max(200).optional() }).strict().parse(req.body);
        if (['archive', 'trash', 'spam', 'inbox', 'move'].includes(b.action)) requirePerm(req.ctx, 'email.send');
        const t = await visibleThread(req, id);
        const m = await needMailbox(req);
        const store = await req.store();
        const msgs = (await store.records(({ rec }) => rec.find('messages', { thread_id: id }))).filter((x) => Number(x.uid) > 0);
        const byFolder = new Map<string, number[]>();
        for (const x of msgs) byFolder.set(x.folder as string, [...(byFolder.get(x.folder as string) ?? []), Number(x.uid)]);
        const folders = await store.records(({ rec }) => rec.find('folders', { mailbox_id: m.id as string }));
        const special = (u: string) => folders.find((f) => f.special_use === u)?.path as string | undefined;
        if (b.action === 'read' || b.action === 'unread') {
          for (const [f, uids] of byFolder) await onServer(req.ctx.tenantId, m, (s) => s.flags(f, uids, b.action === 'read' ? ['\\Seen'] : [], b.action === 'unread' ? ['\\Seen'] : []));
          await store.records(async ({ rec }) => { await rec.update('messages', { thread_id: id, outgoing: false }, { seen: b.action === 'read' }); await rec.update('threads', { id }, { unread_count: b.action === 'read' ? 0 : msgs.filter((x) => !x.outgoing).length || 1 }); });
        } else if (b.action === 'star' || b.action === 'unstar') {
          const last = msgs.sort((a, c) => new Date(c.date as Date).getTime() - new Date(a.date as Date).getTime())[0];
          if (last) await onServer(req.ctx.tenantId, m, (s) => s.flags(last.folder as string, [Number(last.uid)], b.action === 'star' ? ['\\Flagged'] : [], b.action === 'unstar' ? ['\\Flagged'] : []));
          await store.records(({ rec }) => rec.update('threads', { id }, { starred: b.action === 'star' }));
        } else {
          const dest = b.action === 'move' ? b.folder : b.action === 'inbox' ? special('\\Inbox') : special(b.action === 'trash' ? '\\Trash' : b.action === 'spam' ? '\\Junk' : '\\Archive');
          if (!dest || !folders.some((f) => f.path === dest)) throw new HttpError(422, 'no_folder', 'Your mailbox has no such folder.');
          for (const [f, uids] of byFolder) if (f !== dest && !folders.find((x) => x.path === f && x.special_use === '\\Sent')) await onServer(req.ctx.tenantId, m, (s) => s.move(f, uids, dest));
          // the moved mail gets new numbers in the new folder: it waits there without a number until the next refresh
          await store.records(async ({ rec }) => {
            // negative uids below the lowest one in that folder: unique there and always within an int column
            let low = Math.min(0, Number((await rec.find('messages', { mailbox_id: m.id as string, folder: dest }, { orderBy: [['uid', 'asc']], limit: 1 }))[0]?.uid ?? 0));
            for (const x of msgs) if (x.folder !== dest && !folders.find((f) => f.path === x.folder && f.special_use === '\\Sent')) await rec.update('messages', { id: x.id as string }, { folder: dest, uid: --low });
            await rec.update('threads', { id }, { folders: [...new Set([...arr<string>(t.folders).filter((f) => folders.find((x) => x.path === f && x.special_use === '\\Sent') || f === '(sent)'), dest])], updated_at: now() });
          });
          void syncMailbox(req.ctx.tenantId, m, { force: true }).catch(() => {});
        }
        return { ok: true };
      });
      // give a thread to a person, link it to customers, make it private, labels
      app.patch('/threads/:id', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b0 = z.object({ assignedUserId: uuid.nullable().optional(), assignToMe: z.literal(true).optional(), customerIds: z.array(uuid).max(10).optional(), private: z.boolean().optional(), labels: z.array(z.string().trim().min(1).max(40)).max(10).optional() }).strict().parse(req.body);
        const { assignToMe, ...b } = { ...b0, ...(b0.assignToMe ? { assignedUserId: req.ctx.userId ?? null } : {}) };
        void assignToMe;
        await visibleThread(req, id);
        if (b.assignedUserId !== undefined || b.customerIds !== undefined) requirePerm(req.ctx, 'email.manage');
        if (b.private !== undefined && !req.ctx.perms.includes('*')) throw new HttpError(403, 'forbidden', 'Only the owner can make a mail private.');
        if (b.customerIds) for (const c of b.customerIds) if (!(await core.customers.get(req.ctx.tenantId, c, { asUser: req.ctx.userId ?? null }).catch(() => null))) throw new HttpError(404, 'not_found', 'Customer not found');
        await (await req.store()).records(({ rec }) => rec.update('threads', { id }, {
          ...(b.assignedUserId !== undefined ? { assigned_user_id: b.assignedUserId } : {}), ...(b.customerIds ? { customer_ids: b.customerIds } : {}),
          ...(b.private !== undefined ? { private: b.private } : {}), ...(b.labels ? { labels: [...new Set(b.labels)] } : {}), updated_at: now() }));
        return { ok: true };
      });
      // customers to link a mail to (only those the person sees)
      app.get('/customer-search', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const { q } = z.object({ q: z.string().trim().min(1).max(100) }).parse(req.query);
        const rows = await core.customers.list(req.ctx.tenantId, { q, limit: 10 }, { asUser: req.ctx.userId ?? null }).catch(() => []);
        return { data: rows.map((c) => ({ id: c.id, name: c.business_name, code: c.code, email: c.email })) };
      });
      // a customer's mail (Customers page → ✉️)
      app.get('/customers/:id/threads', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const m = await needMailbox(req);
        const cust = await customers(req.ctx.tenantId);
        const rows = await (await req.store()).records(({ rec }) => rec.find('threads', { mailbox_id: m.id as string }, { orderBy: [['last_date', 'desc']], limit: 5000 }));
        return { data: rows.filter((t) => arr<string>(t.customer_ids).includes(id) && seesThread(req.ctx, t, cust.owners)).slice(0, 100).map((t) => threadView(t, cust.names)) };
      });

      // ------------------------------------------------------------ sending
      app.post('/send', async (req, reply) => {
        requirePerm(req.ctx, 'email.send');
        const b = sendBody.parse(req.body);
        const m = await needMailbox(req);
        if (b.threadId) await visibleThread(req, b.threadId);
        if (b.replyTo) {
          const orig = await (await req.store()).records(({ rec }) => rec.get('messages', b.replyTo!));
          if (!orig) throw new HttpError(404, 'not_found', 'Mail not found');
          await visibleThread(req, orig.thread_id as string);
        }
        if (!b.text.trim() && !b.html) throw new HttpError(400, 'empty', 'Write something first.');
        const files = b.attachments.map((x) => ({ filename: x.filename, content: Buffer.from(x.contentBase64, 'base64'), contentType: x.contentType }));
        if (files.reduce((n, f) => n + f.content.length, 0) > MAX_ATTACH_BYTES) throw new HttpError(413, 'too_big', 'Attachments can be up to 4 MB together. For bigger files, share a link.');
        if (b.sendAt && b.sendAt.getTime() > now().getTime() + 60_000) {
          if (files.length) throw new HttpError(422, 'no_attachments_later', 'A mail sent later cannot carry attachments yet. Send it now, or add a link.');
          const id = uuidv7();
          const { attachments: _a, sendAt: _s, ...rest } = b;
          await (await req.store()).records(({ rec }) => rec.insert('scheduled', { id, mailbox_id: m.id as string, send_at: b.sendAt!, payload: { ...rest, attachments: [], userId: req.ctx.userId ?? null }, status: 'pending', error: null, created_by: req.ctx.userId ?? null, created_at: now(), sent_at: null }));
          return reply.code(202).send({ scheduled: true, id, sendAt: b.sendAt });
        }
        const r = await deliver(req.ctx.tenantId, m, b, req.ctx.userId ?? null, files);
        return reply.code(201).send({ sent: true, ...r });
      });
      app.get('/scheduled', async (req) => {
        requirePerm(req.ctx, 'email.send');
        const rows = await (await req.store()).records(({ rec }) => rec.find('scheduled', { status: { in: ['pending', 'failed'] } }, { orderBy: [['send_at', 'asc']], limit: 200 }));
        const mine = req.ctx.perms.includes('*') || can(req.ctx, 'email.manage') ? rows : rows.filter((r) => r.created_by === req.ctx.userId);
        return { data: mine.map((r) => { const p = (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as { to?: Addr[]; subject?: string }; return { id: r.id, sendAt: r.send_at, status: r.status, error: r.error, to: p.to ?? [], subject: p.subject ?? '' }; }) };
      });
      app.delete('/scheduled/:id', async (req) => {
        requirePerm(req.ctx, 'email.send');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const store = await req.store();
        const r = await store.records(({ rec }) => rec.get('scheduled', id));
        if (!r || (r.created_by !== req.ctx.userId && !can(req.ctx, 'email.manage'))) throw new HttpError(404, 'not_found', 'Not found');
        if (r.status !== 'pending') throw new HttpError(409, 'not_pending', 'Already sent or cancelled.');
        await store.records(({ rec }) => rec.update('scheduled', { id }, { status: 'cancelled', payload: {} }));
        return { ok: true };
      });

      // ------------------------------------------------------------ templates
      app.get('/templates', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const rows = await (await req.store()).records(({ rec }) => rec.find('templates', {}, { orderBy: [['name', 'asc']], limit: 500 }));
        return { data: rows.map((t) => ({ id: t.id, name: t.name, subject: t.subject, body: t.body, variables: variablesIn(String(t.subject), String(t.body)) })), variables: VARIABLES };
      });
      const saveTemplate = async (req: FastifyRequest, id: string | null) => {
        requirePerm(req.ctx, 'email.send');
        const b = templateBody.parse(req.body);
        const bad = unknownVariables(b.subject, b.body);
        if (bad.length) throw new HttpError(400, 'unknown_variable', `Unknown variable${bad.length > 1 ? 's' : ''}: ${bad.map((v) => `{{${v}}}`).join(', ')}. Pick from the list.`);
        const store = await req.store();
        const at = now();
        return store.records(async ({ rec }) => {
          const same = (await rec.find('templates', {})).find((t) => String(t.name).toLowerCase() === b.name.toLowerCase() && t.id !== id);
          if (same) throw new HttpError(409, 'name_taken', 'A template with this name exists already.');
          if (id) { if (!(await rec.update('templates', { id }, { ...b, updated_at: at }))) throw new HttpError(404, 'not_found', 'Template not found'); return { id }; }
          const nid = uuidv7(); await rec.insert('templates', { id: nid, ...b, created_by: req.ctx.userId ?? null, created_at: at, updated_at: at }); return { id: nid };
        });
      };
      app.post('/templates', async (req, reply) => reply.code(201).send(await saveTemplate(req, null)));
      app.put('/templates/:id', async (req) => saveTemplate(req, z.object({ id: uuid }).parse(req.params).id));
      app.delete('/templates/:id', async (req) => {
        requirePerm(req.ctx, 'email.send');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const store = await req.store();
        const t = await store.records(({ rec }) => rec.get('templates', id));
        if (!t) throw new HttpError(404, 'not_found', 'Template not found');
        if (t.created_by !== req.ctx.userId && !can(req.ctx, 'email.manage')) throw new HttpError(403, 'forbidden', 'Only its maker or an admin can delete this template.');
        await store.records(({ rec }) => rec.delete('templates', { id }));
        return { ok: true };
      });
      // a template filled in for one customer (values from the CRM; the person checks and can change everything)
      app.post('/templates/:id/fill', async (req) => {
        requirePerm(req.ctx, 'email.send');
        const { id } = z.object({ id: uuid }).parse(req.params);
        const b = z.object({ customerId: uuid, orderId: uuid.optional(), invoiceId: uuid.optional() }).strict().parse(req.body);
        const t = await (await req.store()).records(({ rec }) => rec.get('templates', id));
        if (!t) throw new HttpError(404, 'not_found', 'Template not found');
        const need = variablesIn(String(t.subject), String(t.body));
        const r = await values(req.ctx, b, need);
        return { to: r.customer.email ? [{ address: r.customer.email, name: r.customer.name }] : [], subject: fill(String(t.subject), r.values), body: fill(String(t.body), r.values), values: r.values,
          missing: missingIn(r.values, String(t.subject), String(t.body)), customer: r.customer };
      });

      // ------------------------------------------------------------ AI (the AI app, with the person's key and rights)
      app.post('/ai/reply', async (req) => {
        requirePerm(req.ctx, 'email.send');
        const b = z.object({ threadId: uuid, language: z.enum(['en', 'hi', 'hinglish']).default('en'), tone: z.enum(['polite', 'friendly', 'formal', 'short']).default('polite'), instruction: z.string().trim().max(500).optional() }).strict().parse(req.body);
        const t = await visibleThread(req, b.threadId); const m = await needMailbox(req);
        return ai(req, { task: 'reply', subject: t.subject, messages: await threadText(req, t, m), language: b.language, tone: b.tone, instruction: b.instruction ?? null, business: m.display_name ?? null });
      });
      app.post('/ai/summary', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const b = z.object({ threadId: uuid }).strict().parse(req.body);
        const t = await visibleThread(req, b.threadId); const m = await needMailbox(req);
        return ai(req, { task: 'summary', subject: t.subject, messages: await threadText(req, t, m, 10) });
      });
      app.post('/ai/template', async (req) => {
        requirePerm(req.ctx, 'email.send');
        const b = z.object({ request: z.string().trim().min(5).max(500), language: z.enum(['en', 'hi', 'hinglish']).default('en') }).strict().parse(req.body);
        const r = await ai<{ name: string; subject: string; body: string }>(req, { task: 'template', request: b.request, language: b.language, variables: VARIABLES.map(([k, label]) => ({ key: k, label })) });
        const bad = unknownVariables(r.subject ?? '', r.body ?? '');
        return { ...r, unknownVariables: bad, note: 'AI-made: check it, then save it as a template.' };
      });
      app.post('/ai/order', async (req) => {
        requirePerm(req.ctx, 'email.read');
        const b = z.object({ threadId: uuid, customerId: uuid.optional() }).strict().parse(req.body);
        const t = await visibleThread(req, b.threadId); const m = await needMailbox(req);
        const customerId = b.customerId ?? arr<string>(t.customer_ids)[0];
        if (!customerId) throw new HttpError(422, 'no_customer', 'Link this mail to a customer first.');
        const msgs = await threadText(req, t, m, 1);
        return ai(req, { task: 'order', customerId, text: (msgs[msgs.length - 1]?.text ?? String(t.snippet ?? '')).slice(0, 2000) });
      });
    }
  });
}

const UI_DIR = new URL('../ui', import.meta.url).pathname;
const can = (ctx: TenantContext, p: string) => ctx.perms.includes('*') || ctx.perms.includes(p);
/** A short, safe reason from a mail server error (never the password, never a long server text). */
export function serverReason(e: unknown): string {
  const any = e as { authenticationFailed?: boolean; responseCode?: number; code?: string; message?: string; responseText?: string };
  if (any?.authenticationFailed || /auth|credential|login|password|535|534/i.test(`${any?.code ?? ''} ${any?.message ?? ''} ${any?.responseText ?? ''}`)) return 'the email or password was not accepted';
  if (/ENOTFOUND|EAI_AGAIN/.test(String(any?.code ?? any?.message))) return 'the server name was not found';
  if (/ETIMEDOUT|timeout/i.test(String(any?.code ?? any?.message))) return 'the server took too long';
  if (/ECONNREFUSED/.test(String(any?.code ?? any?.message))) return 'the server refused the connection';
  if (/certificate|self signed|CERT_/i.test(String(any?.code ?? any?.message))) return 'the server\'s security certificate is not valid';
  return 'connection problem';
}
