import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from '@crm/db';
import { AppError } from '@crm/shared';
import type { OtpSender } from '../identity/otp.js';
import { notify } from '../notifications/routes.js';
import { groupBySimilarity, mostLike, type GroupSimilar } from './similar.js';

/**
 * N11 (2026-12-18): feedback and suggestions from subscribers to the One team, so the most-asked fixes get built.
 * A ticket belongs to the business and the person who sent it; the business's owner (and team.manage) see all of the
 * business's tickets, everyone else only their own. The team (platform admins, One Admin) answers, sets status and
 * priority, merges duplicates (their asker and votes join the ticket they merge into) and puts the most-asked ones on the
 * task list. The feature board shows ideas the team put there: title, status and votes only (never who asked).
 * Nothing of the business's own data is attached by itself: only the page, the app, the browser and the time.
 */
export type TicketType = 'bug' | 'idea' | 'question';
export type TicketStatus = 'new' | 'seen' | 'planned' | 'in_progress' | 'done' | 'wont_do';
export interface Person { tenantId: string; userId: string; perms: string[] }
interface Row {
  id: string; tenant_id: string; user_id: string; type: TicketType; title: string; detail: string | null; status: TicketStatus; priority: string;
  page: string | null; app: string | null; browser: string | null; screenshot: string | null; merged_into: string | null; on_board: boolean;
  board_title: string | null; task_status: string; created_at: Date; updated_at: Date; last_reply_at: Date | null; done_at: Date | null;
}

const MAX_SHOT = 1_500_000;                     // bytes after decoding
const PER_USER_HOUR = 10, PER_BUSINESS_DAY = 50;
/** Plain text only: control characters out (keeps new lines and tabs); the screens show it as text, mails escape it. */
export const clean = (s: string, max: number) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
const SHOT = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/;
const MAGIC: Record<string, (b: Buffer) => boolean> = {
  png: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpeg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  webp: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP'
};

export class FeedbackService {
  constructor(private d: { adminPool: Pool; platformDir: string; mailer?: OtpSender; publicUrl?: string; group?: GroupSimilar }) {}
  private get q() { return this.d.adminPool; }
  private manages(p: Person) { return p.perms.includes('*') || p.perms.includes('team.manage'); }

  // ------------------------------------------------------------------------------------------------ subscribers
  async submit(p: Person, b: { type: TicketType; title: string; detail?: string; page?: string; app?: string; browser?: string; screenshot?: string }) {
    const recent = (await this.q.query<{ u: number; t: number }>(
      `SELECT count(*) FILTER (WHERE user_id=$2 AND created_at > now() - interval '1 hour')::int AS u,
              count(*) FILTER (WHERE created_at > now() - interval '1 day')::int AS t FROM feedback_tickets WHERE tenant_id=$1`, [p.tenantId, p.userId])).rows[0]!;
    if (recent.u >= PER_USER_HOUR || recent.t >= PER_BUSINESS_DAY) throw new AppError(429, 'feedback_too_many', 'Too many messages in a short time. Please try again a little later.');
    const title = clean(b.title, 140);
    if (title.length < 3) throw new AppError(400, 'title_short', 'Write a few words in the title.');
    const id = randomUUID();
    const shot = b.screenshot ? await this.saveShot(id, b.screenshot) : null;
    const page = b.page ? clean(b.page.split('?')[0]!.split('#')[0]!, 200) : null;
    const app = b.app && /^[a-z][a-z0-9-]{1,39}$/.test(b.app) ? b.app : null;
    await this.q.query(`INSERT INTO feedback_tickets (id, tenant_id, user_id, type, title, detail, page, app, browser, screenshot) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, p.tenantId, p.userId, b.type, title, b.detail ? clean(b.detail, 5000) || null : null, page, app, b.browser ? clean(b.browser, 300) : null, shot]);
    return this.ticket(p, id);
  }
  private async saveShot(id: string, dataUrl: string): Promise<string> {
    const m = SHOT.exec(dataUrl.replace(/\s/g, ''));
    if (!m) throw new AppError(400, 'screenshot_type', 'The screenshot must be a PNG, JPEG or WebP picture.');
    const buf = Buffer.from(m[2]!, 'base64');
    if (buf.byteLength > MAX_SHOT) throw new AppError(413, 'screenshot_big', 'The screenshot is too big (1.5 MB at most).');
    if (!MAGIC[m[1]!]!(buf)) throw new AppError(400, 'screenshot_type', 'That file is not a picture.');
    const dir = path.join(this.d.platformDir, 'feedback');
    await mkdir(dir, { recursive: true });
    const name = `${id}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
    await writeFile(path.join(dir, name), buf, { mode: 0o640 });
    return name;
  }

  /** The person's tickets (the business's owner / team.manage: all of the business's). Newest first. */
  async mine(p: Person) {
    const rows = (await this.q.query<Row & { root_status: TicketStatus | null; root_title: string | null; replies: number }>(
      `SELECT t.*, r.status AS root_status, coalesce(r.board_title, r.title) AS root_title,
              (SELECT count(*)::int FROM feedback_messages m WHERE m.ticket_id = t.id AND m.author='team' AND NOT m.internal) AS replies
         FROM feedback_tickets t LEFT JOIN feedback_tickets r ON r.id = t.merged_into
        WHERE t.tenant_id=$1 AND ($3 OR t.user_id=$2) ORDER BY t.created_at DESC LIMIT 200`, [p.tenantId, p.userId, this.manages(p)])).rows;
    return rows.map((r) => ({ ...this.shape(r), replies: r.replies, joined: r.merged_into ? { title: r.root_title, status: r.root_status } : null }));
  }
  private shape(r: Row) {
    return { id: r.id, type: r.type, title: r.title, detail: r.detail, status: r.status, page: r.page, app: r.app, hasScreenshot: !!r.screenshot,
      createdAt: r.created_at, updatedAt: r.updated_at, lastReplyAt: r.last_reply_at, doneAt: r.done_at };
  }
  private async own(p: Person, id: string): Promise<Row> {
    const r = (await this.q.query<Row>('SELECT * FROM feedback_tickets WHERE id=$1 AND tenant_id=$2', [id, p.tenantId])).rows[0];
    if (!r || (!this.manages(p) && r.user_id !== p.userId)) throw new AppError(404, 'not_found', 'No such ticket');
    return r;
  }
  async ticket(p: Person, id: string) {
    const r = await this.own(p, id);
    const root = r.merged_into ? (await this.q.query<Row>('SELECT * FROM feedback_tickets WHERE id=$1', [r.merged_into])).rows[0] : undefined;
    const messages = (await this.q.query(`SELECT id, author, body, created_at AS "createdAt" FROM feedback_messages WHERE ticket_id = ANY($1) AND NOT internal ORDER BY created_at`,
      [[r.id, ...(root && root.tenant_id === p.tenantId ? [root.id] : [])]])).rows;
    return { ...this.shape(r), messages, joined: root ? { title: root.board_title ?? root.title, status: root.status } : null };
  }
  async reply(p: Person, id: string, body: string) {
    const r = await this.own(p, id);
    const text = clean(body, 5000);
    if (!text) throw new AppError(400, 'empty', 'Write something first.');
    await this.q.query(`INSERT INTO feedback_messages (id, ticket_id, author, user_id, body) VALUES ($1,$2,'user',$3,$4)`, [randomUUID(), r.id, p.userId, text]);
    await this.q.query(`UPDATE feedback_tickets SET updated_at=now(), status = CASE WHEN status IN ('done','wont_do') THEN 'seen' ELSE status END WHERE id=$1`, [r.id]);
    return this.ticket(p, id);
  }
  async screenshotOf(p: Person | null, id: string): Promise<{ buf: Buffer; type: string }> {
    const r = p ? await this.own(p, id) : (await this.q.query<Row>('SELECT * FROM feedback_tickets WHERE id=$1', [id])).rows[0];
    if (!r?.screenshot) throw new AppError(404, 'not_found', 'No screenshot');
    const buf = await readFile(path.join(this.d.platformDir, 'feedback', path.basename(r.screenshot))).catch(() => null);
    if (!buf) throw new AppError(404, 'not_found', 'No screenshot');
    return { buf, type: r.screenshot.endsWith('.png') ? 'image/png' : r.screenshot.endsWith('.webp') ? 'image/webp' : 'image/jpeg' };
  }

  /** While typing: alike ideas already on the board (any business; only the board's words) and the business's own open tickets. */
  async similar(p: Person, text: string) {
    if (text.trim().length < 4) return { data: [] };
    const board = (await this.q.query<{ id: string; text: string; status: string; votes: number; mine: boolean }>(
      `SELECT t.id, coalesce(t.board_title, t.title) AS text, t.status, (SELECT count(*)::int FROM feedback_votes v WHERE v.ticket_id=t.id) AS votes,
              EXISTS (SELECT 1 FROM feedback_votes v WHERE v.ticket_id=t.id AND v.user_id=$1) AS mine
         FROM feedback_tickets t WHERE t.on_board AND t.merged_into IS NULL AND t.status <> 'wont_do'`, [p.userId])).rows;
    const own = (await this.q.query<{ id: string; text: string; status: string }>(
      `SELECT id, title || ' ' || coalesce(detail, '') AS text, status FROM feedback_tickets
        WHERE tenant_id=$1 AND merged_into IS NULL AND NOT on_board AND status NOT IN ('done','wont_do') AND ($3 OR user_id=$2)`, [p.tenantId, p.userId, this.manages(p)])).rows;
    const hits = mostLike(text, [...board.map((b) => ({ ...b, where: 'board' as const })), ...own.map((o) => ({ ...o, votes: 0, mine: false, where: 'yours' as const }))]);
    return { data: hits.map((h) => ({ id: h.id, title: h.where === 'board' ? h.text : h.text.split(' ').slice(0, 20).join(' '), status: h.status, votes: h.votes, voted: h.mine, where: h.where })) };
  }
  /** The feature board: ideas the team put there, most votes first. Title, status, votes; never who asked. */
  async board(p: Person) {
    const rows = (await this.q.query(
      `SELECT t.id, coalesce(t.board_title, t.title) AS title, t.status,
              (SELECT count(*)::int FROM feedback_votes v WHERE v.ticket_id=t.id) AS votes,
              EXISTS (SELECT 1 FROM feedback_votes v WHERE v.ticket_id=t.id AND v.user_id=$1) AS voted
         FROM feedback_tickets t WHERE t.on_board AND t.merged_into IS NULL AND t.status <> 'wont_do'
        ORDER BY (t.status = 'done'), votes DESC, t.created_at DESC LIMIT 200`, [p.userId])).rows;
    return { data: rows };
  }
  async vote(p: Person, id: string, on: boolean) {
    const t = (await this.q.query<{ id: string }>(`SELECT id FROM feedback_tickets WHERE id=$1 AND on_board AND merged_into IS NULL`, [id])).rows[0];
    if (!t) throw new AppError(404, 'not_found', 'No such idea on the board');
    if (on) await this.q.query('INSERT INTO feedback_votes (ticket_id, tenant_id, user_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [id, p.tenantId, p.userId]);
    else await this.q.query('DELETE FROM feedback_votes WHERE ticket_id=$1 AND user_id=$2', [id, p.userId]);
    const votes = Number((await this.q.query<{ n: string }>('SELECT count(*) AS n FROM feedback_votes WHERE ticket_id=$1', [id])).rows[0]!.n);
    return { votes, voted: on };
  }

  // ------------------------------------------------------------------------------------------------ the team (One Admin)
  /** Who asked for a ticket: its sender, the senders of tickets merged into it, and everyone who voted. */
  private async askers(id: string) {
    return (await this.q.query<{ tenant_id: string; user_id: string }>(
      `SELECT tenant_id, user_id FROM feedback_tickets WHERE id=$1 OR merged_into=$1
       UNION SELECT tenant_id, user_id FROM feedback_votes WHERE ticket_id=$1`, [id])).rows;
  }
  async inbox(f: { type?: string; status?: string; app?: string; tenantId?: string; pilot?: boolean; task?: string; merged?: boolean }) {
    const where: string[] = []; const v: unknown[] = [];
    const add = (sql: string, val: unknown) => { v.push(val); where.push(sql.replace('$?', `$${v.length}`)); };
    if (!f.merged) where.push('t.merged_into IS NULL');
    if (f.type) add('t.type = $?', f.type);
    if (f.status) add('t.status = $?', f.status);
    if (f.app) add('t.app = $?', f.app);
    if (f.tenantId) add('t.tenant_id = $?', f.tenantId);
    if (f.task) add('t.task_status = $?', f.task);
    if (f.pilot) where.push(`coalesce(tn.settings->>'pilot','false') = 'true'`);
    const rows = (await this.q.query(
      `SELECT t.id, t.type, t.title, t.status, t.priority, t.app, t.page, t.on_board AS "onBoard", t.task_status AS "taskStatus", t.created_at AS "createdAt", t.updated_at AS "updatedAt",
              t.merged_into AS "mergedInto", coalesce(tn.display_name, tn.legal_name) AS business, t.tenant_id AS "tenantId", coalesce(tn.settings->>'pilot','false') = 'true' AS pilot,
              (SELECT count(*)::int FROM feedback_tickets c WHERE c.merged_into=t.id) AS merged,
              (SELECT count(*)::int FROM feedback_votes v WHERE v.ticket_id=t.id) AS votes,
              (SELECT count(*)::int FROM feedback_messages m WHERE m.ticket_id=t.id AND m.author='user') AS "userMessages"
         FROM feedback_tickets t JOIN tenants tn ON tn.id = t.tenant_id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY (t.status IN ('done','wont_do')), t.updated_at DESC LIMIT 500`, v)).rows;
    const open = Number((await this.q.query<{ n: string }>(`SELECT count(*) AS n FROM feedback_tickets WHERE status='new' AND merged_into IS NULL`)).rows[0]!.n);
    return { data: rows, newCount: open };
  }
  async detail(id: string) {
    const r = (await this.q.query<Row & { business: string; email: string | null }>(
      `SELECT t.*, coalesce(tn.display_name, tn.legal_name) AS business, u.email FROM feedback_tickets t JOIN tenants tn ON tn.id=t.tenant_id LEFT JOIN users u ON u.id=t.user_id WHERE t.id=$1`, [id])).rows[0];
    if (!r) throw new AppError(404, 'not_found', 'No such ticket');
    const messages = (await this.q.query(`SELECT id, author, body, internal, created_at AS "createdAt" FROM feedback_messages WHERE ticket_id=$1 ORDER BY created_at`, [id])).rows;
    const merged = (await this.q.query(`SELECT t.id, t.title, t.created_at AS "createdAt", coalesce(tn.display_name, tn.legal_name) AS business FROM feedback_tickets t JOIN tenants tn ON tn.id=t.tenant_id WHERE t.merged_into=$1 ORDER BY t.created_at`, [id])).rows;
    const askers = await this.askers(id);
    const errors = r.type === 'bug' ? await this.errorsNear(r) : null;
    return { ...this.shape(r), priority: r.priority, browser: r.browser, onBoard: r.on_board, boardTitle: r.board_title, taskStatus: r.task_status, mergedInto: r.merged_into,
      business: r.business, tenantId: r.tenant_id, askerEmail: r.email, messages, merged, businesses: new Set(askers.map((a) => a.tenant_id)).size, people: new Set(askers.map((a) => a.user_id)).size, errors };
  }
  /** For a bug: the error summary the host wrote around that time (the digest is per container, not per business). */
  private async errorsNear(r: Row) {
    const raw = await readFile(path.join(this.d.platformDir, 'errors-latest.md'), 'utf8').catch(() => null);
    if (!raw) return { note: 'No error summary on the server yet.', lines: [] as string[] };
    const ageH = (Date.now() - r.created_at.getTime()) / 3_600_000;
    const want = ['crm-api', 'crm-web', ...(r.app ? [`crm-app-${r.app}`] : [])];
    const lines: string[] = []; let keep = false;
    for (const l of raw.split('\n')) {
      if (l.startsWith('### ')) keep = want.includes(l.slice(4).trim());
      else if (l.startsWith('## ')) keep = false;
      if (keep && l.trim()) lines.push(l.slice(0, 300));
    }
    return { note: ageH > 48 ? 'This summary is from the last 24 hours; the ticket is older.' : 'Errors of the last 24 hours from the parts this page uses (all businesses together).', lines: lines.slice(0, 40) };
  }
  async teamReply(adminUserId: string, id: string, body: string, internal: boolean) {
    const r = (await this.q.query<Row>('SELECT * FROM feedback_tickets WHERE id=$1', [id])).rows[0];
    if (!r) throw new AppError(404, 'not_found', 'No such ticket');
    const text = clean(body, 5000);
    if (!text) throw new AppError(400, 'empty', 'Write something first.');
    await this.q.query(`INSERT INTO feedback_messages (id, ticket_id, author, user_id, body, internal) VALUES ($1,$2,'team',$3,$4,$5)`, [randomUUID(), id, adminUserId, text, internal]);
    await this.q.query(`UPDATE feedback_tickets SET updated_at=now(), ${internal ? '' : "last_reply_at=now(), "}status = CASE WHEN status='new' THEN 'seen' ELSE status END WHERE id=$1`, [id]);
    if (!internal) await this.tell([{ tenant_id: r.tenant_id, user_id: r.user_id }], r, 'reply');
    return this.detail(id);
  }
  async update(id: string, b: { status?: TicketStatus; priority?: string; onBoard?: boolean; boardTitle?: string | null; taskStatus?: 'none' | 'approved' | 'added' }) {
    const r = (await this.q.query<Row>('SELECT * FROM feedback_tickets WHERE id=$1', [id])).rows[0];
    if (!r) throw new AppError(404, 'not_found', 'No such ticket');
    if (r.merged_into && (b.status || b.onBoard)) throw new AppError(409, 'merged', 'This ticket was merged; change the ticket it joined.');
    const sets: string[] = ['updated_at=now()']; const v: unknown[] = [id];
    const set = (col: string, val: unknown) => { v.push(val); sets.push(`${col}=$${v.length}`); };
    if (b.status) { set('status', b.status); if (b.status === 'done') sets.push('done_at=now()'); }
    if (b.priority) set('priority', b.priority);
    if (b.onBoard !== undefined) set('on_board', b.onBoard);
    if (b.boardTitle !== undefined) set('board_title', b.boardTitle ? clean(b.boardTitle, 140) : null);
    if (b.taskStatus) set('task_status', b.taskStatus);
    await this.q.query(`UPDATE feedback_tickets SET ${sets.join(', ')} WHERE id=$1`, v);
    if (b.status === 'done' && r.status !== 'done') await this.tell(await this.askers(id), { ...r, board_title: b.boardTitle ?? r.board_title }, 'done');
    return this.detail(id);
  }
  /** A duplicate joins another ticket: its asker and votes count there; tickets merged into it move along (no chains). */
  async merge(id: string, intoId: string) {
    if (id === intoId) throw new AppError(400, 'same', 'A ticket cannot join itself.');
    const into = (await this.q.query<Row>('SELECT * FROM feedback_tickets WHERE id=$1', [intoId])).rows[0];
    const dup = (await this.q.query<Row>('SELECT * FROM feedback_tickets WHERE id=$1', [id])).rows[0];
    if (!into || !dup) throw new AppError(404, 'not_found', 'No such ticket');
    if (into.merged_into) throw new AppError(409, 'merged', 'That ticket was merged itself; choose the ticket it joined.');
    const c = await this.q.connect();
    try {
      await c.query('BEGIN');
      await c.query('UPDATE feedback_tickets SET merged_into=$2, on_board=false, updated_at=now() WHERE id=$1 OR merged_into=$1', [id, intoId]);
      await c.query(`INSERT INTO feedback_votes (ticket_id, tenant_id, user_id, created_at) SELECT $2, tenant_id, user_id, created_at FROM feedback_votes WHERE ticket_id=$1 ON CONFLICT DO NOTHING`, [id, intoId]);
      await c.query('DELETE FROM feedback_votes WHERE ticket_id=$1', [id]);
      await c.query('UPDATE feedback_tickets SET updated_at=now() WHERE id=$1', [intoId]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    return this.detail(intoId);
  }
  /** Most asked: open tickets by how many businesses (and people) asked, with paid / pilot counts. */
  async mostRequested(limit = 50) {
    const rows = (await this.q.query(
      `WITH askers AS (
         SELECT coalesce(t.merged_into, t.id) AS root, t.tenant_id, t.user_id FROM feedback_tickets t
         UNION SELECT v.ticket_id, v.tenant_id, v.user_id FROM feedback_votes v)
       SELECT r.id, r.type, coalesce(r.board_title, r.title) AS title, r.status, r.task_status AS "taskStatus", r.on_board AS "onBoard",
              count(DISTINCT a.tenant_id)::int AS businesses, count(DISTINCT a.user_id)::int AS people,
              count(DISTINCT a.tenant_id) FILTER (WHERE EXISTS (SELECT 1 FROM app_subscriptions s WHERE s.tenant_id=a.tenant_id AND s.status='active'))::int AS paid,
              count(DISTINCT a.tenant_id) FILTER (WHERE coalesce(tn.settings->>'pilot','false')='true')::int AS pilot
         FROM askers a JOIN feedback_tickets r ON r.id = a.root AND r.merged_into IS NULL JOIN tenants tn ON tn.id = a.tenant_id
        WHERE r.type IN ('idea','bug') AND r.status NOT IN ('done','wont_do')
        GROUP BY r.id ORDER BY businesses DESC, people DESC, r.created_at LIMIT $1`, [limit])).rows;
    return { data: rows };
  }
  /** Alike open tickets the team may want to merge (similarity now; an AI grouping can take its place). */
  async groups() {
    const open = (await this.q.query<{ id: string; title: string; text: string; type: string }>(
      `SELECT id, title, type, title || ' ' || coalesce(detail,'') AS text FROM feedback_tickets WHERE merged_into IS NULL AND status NOT IN ('done','wont_do') ORDER BY created_at DESC LIMIT 400`)).rows;
    const groups = await (this.d.group ?? groupBySimilarity())(open.map((o) => ({ id: o.id, text: o.title, alt: o.text })));
    const byId = new Map(open.map((o) => [o.id, o]));
    return { data: groups.map((g) => g.map((id) => ({ id, title: byId.get(id)!.title, type: byId.get(id)!.type }))) };
  }

  /** The bell (that person only) and, when mail is set up, an e-mail. "What's new" (N15) can hook in here later. */
  private async tell(people: { tenant_id: string; user_id: string }[], r: Row, why: 'reply' | 'done') {
    const title = r.board_title ?? r.title;
    const seen = new Set<string>();
    for (const p of people) {
      if (seen.has(p.user_id)) continue; seen.add(p.user_id);
      const link = r.tenant_id === p.tenant_id ? `/app/feedback?t=${r.id}` : '/app/feedback?tab=board';
      await notify(this.q, p.tenant_id, 'core', { kind: why === 'done' ? 'feedback.done' : 'feedback.reply', perm: 'self', userId: p.user_id,
        title: why === 'done' ? `Ready: ${title}`.slice(0, 120) : `The One team replied: ${title}`.slice(0, 120), link }).catch(() => undefined);
      if (this.d.mailer && this.d.publicUrl) {
        const u = (await this.q.query<{ email: string | null }>('SELECT email FROM users WHERE id=$1', [p.user_id])).rows[0];
        if (u?.email) await this.d.mailer.send({ email: u.email }, `${this.d.publicUrl.replace(/\/$/, '')}${link}`, 'feedback_update', { title, status: why === 'done' ? 'done' : 'reply' }).catch(() => undefined);
      }
    }
  }
}
