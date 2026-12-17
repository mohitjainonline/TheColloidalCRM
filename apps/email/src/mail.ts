import { randomUUID } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { simpleParser, type AddressObject } from 'mailparser';

/**
 * Talking to the subscriber's own mail server: IMAP (read) and SMTP (send). The app keeps only an index of the mail;
 * the full message and its attachments are read from the server when someone opens them (`source`, `part`).
 * Everything goes through `MailDriver`, so tests use an in-memory server and the app never depends on a real one.
 */
export interface Addr { address: string; name: string }
export interface MailServer { host: string; address: string; port: number }   // address: the checked public IP to connect to
export interface MailAccount { imap: MailServer; smtp: MailServer; user: string; pass: string }
export interface FolderInfo { path: string; name: string; specialUse: string | null }
export interface AttachmentInfo { part: string; filename: string; size: number; type: string }
export interface HeaderMsg {
  uid: number; messageId: string | null; inReplyTo: string | null; references: string[];
  from: Addr | null; to: Addr[]; cc: Addr[]; subject: string; date: Date; seen: boolean; flagged: boolean;
  snippet: string; attachments: AttachmentInfo[];
}
export interface FolderState { uidValidity: string; uidNext: number; messages: number; unseen: number }
export interface MailSession {
  folders(): Promise<FolderInfo[]>;
  folderState(path: string): Promise<FolderState>;
  /** Headers (and a short text snippet) of messages: newer than `sinceUid`, or since `sinceDate`, or exactly `uids`. */
  headers(path: string, o: { sinceUid?: number; sinceDate?: Date; uids?: number[]; max?: number }): Promise<HeaderMsg[]>;
  source(path: string, uid: number): Promise<Buffer | null>;
  part(path: string, uid: number, part: string): Promise<{ content: Buffer; type: string; filename: string | null } | null>;
  flags(path: string, uids: number[], add: string[], remove: string[]): Promise<void>;
  move(path: string, uids: number[], dest: string): Promise<void>;
  append(path: string, raw: Buffer, flags: string[]): Promise<void>;
  search(path: string, text: string): Promise<number[]>;
  close(): Promise<void>;
}
export interface MailDriver {
  open(a: MailAccount): Promise<MailSession>;
  send(a: MailAccount, raw: Buffer, envelope: { from: string; to: string[] }): Promise<void>;
  verifySmtp(a: MailAccount): Promise<void>;
}

/** A message to send, as One builds it. */
export interface Outgoing {
  from: Addr; to: Addr[]; cc: Addr[]; bcc: Addr[]; subject: string; text: string; html?: string;
  inReplyTo?: string | null; references?: string[]; attachments?: { filename: string; content: Buffer; contentType?: string }[];
  messageId?: string;
  /** extra headers (e.g. a campaign's List-Unsubscribe / List-Unsubscribe-Post, N5) */
  headers?: Record<string, string>;
}

const fmt = (a: Addr) => (a.name ? { name: a.name, address: a.address } : a.address);

/** The raw MIME message (sent by SMTP and, where the server does not keep it itself, saved in Sent). */
export async function compose(m: Outgoing, domain: string): Promise<{ raw: Buffer; messageId: string }> {
  const messageId = m.messageId ?? `<${randomUUID()}@${domain}>`;
  const mail = new MailComposer({
    from: fmt(m.from), to: m.to.map(fmt), cc: m.cc.map(fmt), bcc: m.bcc.map(fmt), subject: m.subject, text: m.text, html: m.html,
    messageId, inReplyTo: m.inReplyTo ?? undefined, references: m.references?.length ? m.references : undefined,
    attachments: m.attachments?.map((x) => ({ filename: x.filename, content: x.content, contentType: x.contentType })),
    headers: { 'X-Mailer': 'One by The Colloidal', ...(m.headers ?? {}) }
  });
  // Bcc is kept out of the headers (nodemailer leaves it out of the built message by default)
  const raw = await new Promise<Buffer>((res, rej) => mail.compile().build((e: Error | null, b: Buffer) => (e ? rej(e) : res(b))));
  return { raw, messageId };
}

// ---------------------------------------------------------------- helpers shared by the real driver and tests
const addrs = (v: AddressObject | AddressObject[] | undefined): Addr[] =>
  (Array.isArray(v) ? v : v ? [v] : []).flatMap((o) => o.value).filter((x) => x.address).map((x) => ({ address: x.address!.toLowerCase(), name: x.name ?? '' }));
// the text form of an HTML mail carries image links as "[https://…]" (often trackers): not in the snippet
export const snippetOf = (text: string | undefined) => (text ?? '').replace(/\[(?:https?:|cid:|data:)[^\]\s]*\]/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
export const refsOf = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/\s+/) : []).map(String).filter((x) => /^<[^<>\s]+>$/.test(x)).slice(-30);

/** Index fields from a (possibly partial) raw message: used for what the envelope does not give (snippet, references). */
export async function parseHead(raw: Buffer): Promise<{ text: string; references: string[]; inReplyTo: string | null; messageId: string | null; from: Addr | null; to: Addr[]; cc: Addr[]; subject: string; date: Date | null }> {
  const p = await simpleParser(raw, { skipHtmlToText: false, skipImageLinks: true, skipTextLinks: true });
  return { text: p.text ?? '', references: refsOf(p.references), inReplyTo: typeof p.inReplyTo === 'string' ? p.inReplyTo : null, messageId: p.messageId ?? null,
    from: addrs(p.from)[0] ?? null, to: addrs(p.to), cc: addrs(p.cc), subject: p.subject ?? '', date: p.date ?? null };
}

function attachmentsOf(node: any, out: AttachmentInfo[] = []): AttachmentInfo[] {
  if (!node) return out;
  if (Array.isArray(node.childNodes) && node.childNodes.length) { for (const c of node.childNodes) attachmentsOf(c, out); return out; }
  const filename = node.dispositionParameters?.filename ?? node.parameters?.name ?? null;
  if (node.disposition === 'attachment' || (filename && !String(node.type ?? '').startsWith('text/'))) {
    out.push({ part: String(node.part ?? '1'), filename: String(filename ?? 'attachment'), size: Number(node.size ?? 0), type: String(node.type ?? 'application/octet-stream') });
  }
  return out;
}

// ---------------------------------------------------------------- the real driver (imapflow + nodemailer)
export const realDriver: MailDriver = {
  async open(a) {
    const c = new ImapFlow({ host: a.imap.address, servername: a.imap.host, port: a.imap.port, secure: true, auth: { user: a.user, pass: a.pass },
      logger: false, disableAutoIdle: true, tls: { servername: a.imap.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' }, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000 } as any);
    c.on('error', () => { /* a dropped connection: the next sync opens a new one */ });
    await c.connect();
    const lock = async <T>(path: string, fn: () => Promise<T>) => { const l = await c.getMailboxLock(path); try { return await fn(); } finally { l.release(); } };
    return {
      async folders() {
        return (await c.list()).filter((f) => !f.flags?.has('\\Noselect')).map((f) => ({ path: f.path, name: f.name, specialUse: (f.specialUse as string | undefined) ?? (f.path.toUpperCase() === 'INBOX' ? '\\Inbox' : null) }));
      },
      async folderState(path) {
        const s = await c.status(path, { uidValidity: true, uidNext: true, messages: true, unseen: true });
        if (!s) throw new Error('folder not found');
        return { uidValidity: String(s.uidValidity ?? ''), uidNext: Number(s.uidNext ?? 1), messages: Number(s.messages ?? 0), unseen: Number(s.unseen ?? 0) };
      },
      async headers(path, o) {
        return lock(path, async () => {
          let range: string | number[];
          if (o.uids) { if (!o.uids.length) return []; range = o.uids; }
          else if (o.sinceDate) { const r = await c.search({ since: o.sinceDate }, { uid: true }); if (!r || !r.length) return []; range = (r as number[]).slice(-(o.max ?? 2000)); }
          else range = `${(o.sinceUid ?? 0) + 1}:*`;
          const out: HeaderMsg[] = [];
          for await (const m of c.fetch(range as any, { uid: true, flags: true, envelope: true, bodyStructure: true, headers: ['references'], source: { maxLength: 8192 } }, { uid: true })) {
            if (o.sinceUid && m.uid <= o.sinceUid) continue;   // "n:*" always returns the last message
            const env: any = m.envelope ?? {};
            let head: Awaited<ReturnType<typeof parseHead>> | null = null;
            try { if (m.source) head = await parseHead(m.source); } catch { head = null; }
            const one = (x: any): Addr | null => (x?.address ? { address: String(x.address).toLowerCase(), name: x.name ?? '' } : null);
            out.push({
              uid: m.uid, messageId: env.messageId ?? head?.messageId ?? null, inReplyTo: env.inReplyTo ?? head?.inReplyTo ?? null,
              references: head?.references ?? refsOf(String(m.headers ?? '').replace(/^references:\s*/i, '')),
              from: one(env.from?.[0]) ?? head?.from ?? null, to: (env.to ?? []).map(one).filter(Boolean) as Addr[], cc: (env.cc ?? []).map(one).filter(Boolean) as Addr[],
              subject: env.subject ?? head?.subject ?? '', date: env.date ? new Date(env.date) : head?.date ?? new Date(),
              seen: !!m.flags?.has('\\Seen'), flagged: !!m.flags?.has('\\Flagged'), snippet: snippetOf(head?.text), attachments: attachmentsOf(m.bodyStructure)
            });
            if (out.length >= (o.max ?? 2000)) break;
          }
          return out;
        });
      },
      async source(path, uid) {
        return lock(path, async () => { const m = await c.fetchOne(String(uid), { source: true }, { uid: true }); return m && m.source ? m.source : null; });
      },
      async part(path, uid, part) {
        return lock(path, async () => {
          const d: any = await c.download(String(uid), part, { uid: true, maxBytes: 25 * 1024 * 1024 });
          if (!d?.content) return null;
          const chunks: Buffer[] = []; for await (const ch of d.content) chunks.push(ch as Buffer);
          return { content: Buffer.concat(chunks), type: d.meta?.contentType ?? 'application/octet-stream', filename: d.meta?.filename ?? null };
        });
      },
      async flags(path, uids, add, remove) {
        if (!uids.length) return;
        await lock(path, async () => { if (add.length) await c.messageFlagsAdd(uids, add, { uid: true }); if (remove.length) await c.messageFlagsRemove(uids, remove, { uid: true }); });
      },
      async move(path, uids, dest) { if (uids.length) await lock(path, async () => { await c.messageMove(uids, dest, { uid: true }); }); },
      async append(path, raw, flags) { await c.append(path, raw, flags); },
      async search(path, text) {
        return lock(path, async () => { const r = await c.search({ or: [{ subject: text }, { from: text }, { to: text }, { body: text }] }, { uid: true }); return Array.isArray(r) ? r : []; });
      },
      async close() { try { await c.logout(); } catch { c.close(); } }
    };
  },
  async send(a, raw, envelope) {
    const t = nodemailer.createTransport({ host: a.smtp.address, port: a.smtp.port, secure: a.smtp.port === 465, requireTLS: a.smtp.port !== 465,
      auth: { user: a.user, pass: a.pass }, tls: { servername: a.smtp.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' }, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000 });
    try { await t.sendMail({ envelope, raw }); } finally { t.close(); }
  },
  async verifySmtp(a) {
    const t = nodemailer.createTransport({ host: a.smtp.address, port: a.smtp.port, secure: a.smtp.port === 465, requireTLS: a.smtp.port !== 465,
      auth: { user: a.user, pass: a.pass }, tls: { servername: a.smtp.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' }, connectionTimeout: 15_000, greetingTimeout: 15_000 });
    try { await t.verify(); } finally { t.close(); }
  }
};

/** Gmail (and Google Workspace) keeps a copy of what is sent over SMTP in its Sent folder by itself: saving it again would duplicate. */
export const serverSavesSent = (smtpHost: string) => /(^|\.)gmail\.com$|(^|\.)googlemail\.com$/.test(smtpHost) || /office365\.com$|outlook\.com$/.test(smtpHost);
