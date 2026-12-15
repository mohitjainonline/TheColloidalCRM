import { simpleParser } from 'mailparser';
import { compose, parseHead, snippetOf, type Addr, type HeaderMsg, type MailAccount, type MailDriver, type MailSession } from './mail.js';

/**
 * An in-memory mail server for tests (IMAP folders with UIDs and flags, SMTP that records what was sent). With
 * `keepsSent` it puts sent mail into Sent by itself, like Gmail does.
 */
interface Msg { uid: number; raw: Buffer; flags: Set<string>; date: Date }
interface Folder { path: string; name: string; specialUse: string | null; uidValidity: string; uidNext: number; msgs: Msg[] }

export class FakeMailServer implements MailDriver {
  folders = new Map<string, Folder>();
  sent: { raw: Buffer; envelope: { from: string; to: string[] } }[] = [];
  logins: string[] = [];
  password = 'app-pass-1234';
  failSmtp = false;
  keepsSent = false;
  constructor() {
    for (const [path, name, su] of [['INBOX', 'Inbox', '\\Inbox'], ['Sent', 'Sent', '\\Sent'], ['Trash', 'Trash', '\\Trash'], ['Junk', 'Spam', '\\Junk'], ['Archive', 'Archive', '\\Archive']] as const)
      this.folders.set(path, { path, name, specialUse: su, uidValidity: '1', uidNext: 1, msgs: [] });
  }
  /** A mail arriving in a folder (INBOX by default). */
  async deliver(m: { from: Addr; to: Addr[]; cc?: Addr[]; subject: string; text?: string; html?: string; inReplyTo?: string; references?: string[]; attachments?: { filename: string; content: Buffer; contentType?: string }[]; date?: Date; messageId?: string; seen?: boolean }, folder = 'INBOX') {
    const { raw, messageId } = await compose({ from: m.from, to: m.to, cc: m.cc ?? [], bcc: [], subject: m.subject, text: m.text ?? '', html: m.html, inReplyTo: m.inReplyTo, references: m.references, attachments: m.attachments, messageId: m.messageId }, 'sender.example.com');
    const withDate = m.date ? Buffer.from(raw.toString('binary').replace(/^Date: .*$/m, `Date: ${m.date.toUTCString()}`), 'binary') : raw;
    const f = this.folders.get(folder)!;
    f.msgs.push({ uid: f.uidNext++, raw: withDate, flags: new Set(m.seen ? ['\\Seen'] : []), date: m.date ?? new Date() });
    return messageId;
  }
  private check(a: MailAccount) { this.logins.push(a.user); if (a.pass !== this.password) throw Object.assign(new Error('Invalid credentials (Failure)'), { authenticationFailed: true }); }

  async open(a: MailAccount): Promise<MailSession> {
    this.check(a);
    const f = (p: string) => { const x = this.folders.get(p); if (!x) throw new Error('no such folder'); return x; };
    const head = async (m: Msg): Promise<HeaderMsg> => {
      const h = await parseHead(m.raw);
      const p = await simpleParser(m.raw);
      return { uid: m.uid, messageId: h.messageId, inReplyTo: h.inReplyTo, references: h.references, from: h.from, to: h.to, cc: h.cc, subject: h.subject, date: h.date ?? m.date,
        seen: m.flags.has('\\Seen'), flagged: m.flags.has('\\Flagged'), snippet: snippetOf(h.text),
        attachments: (p.attachments ?? []).map((x, i) => ({ part: String(i + 2), filename: x.filename ?? 'file', size: x.size, type: x.contentType })) };
    };
    return {
      folders: async () => [...this.folders.values()].map((x) => ({ path: x.path, name: x.name, specialUse: x.specialUse })),
      folderState: async (p) => { const x = f(p); return { uidValidity: x.uidValidity, uidNext: x.uidNext, messages: x.msgs.length, unseen: x.msgs.filter((m) => !m.flags.has('\\Seen')).length }; },
      headers: async (p, o) => {
        const x = f(p);
        const pick = o.uids ? x.msgs.filter((m) => o.uids!.includes(m.uid)) : o.sinceDate ? x.msgs.filter((m) => m.date >= o.sinceDate!) : x.msgs.filter((m) => m.uid > (o.sinceUid ?? 0));
        return Promise.all(pick.slice(0, o.max ?? 2000).map(head));
      },
      source: async (p, uid) => f(p).msgs.find((m) => m.uid === uid)?.raw ?? null,
      part: async (p, uid, part) => {
        const m = f(p).msgs.find((x) => x.uid === uid); if (!m) return null;
        const a = (await simpleParser(m.raw)).attachments?.[Number(part) - 2];
        return a ? { content: a.content, type: a.contentType, filename: a.filename ?? null } : null;
      },
      flags: async (p, uids, add, remove) => { for (const m of f(p).msgs) if (uids.includes(m.uid)) { add.forEach((x) => m.flags.add(x)); remove.forEach((x) => m.flags.delete(x)); } },
      move: async (p, uids, dest) => {
        const from = f(p); const to = f(dest);
        for (const m of from.msgs.filter((x) => uids.includes(x.uid))) to.msgs.push({ ...m, uid: to.uidNext++ });
        from.msgs = from.msgs.filter((x) => !uids.includes(x.uid));
      },
      append: async (p, raw, flags) => { const x = f(p); x.msgs.push({ uid: x.uidNext++, raw, flags: new Set(flags), date: new Date() }); },
      search: async (p, text) => { const out: number[] = []; for (const m of f(p).msgs) if (m.raw.toString('utf8').toLowerCase().includes(text.toLowerCase())) out.push(m.uid); return out; },
      close: async () => {}
    };
  }
  async send(a: MailAccount, raw: Buffer, envelope: { from: string; to: string[] }) {
    this.check(a);
    if (this.failSmtp) throw Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' });
    this.sent.push({ raw, envelope });
    if (this.keepsSent) { const s = this.folders.get('Sent')!; s.msgs.push({ uid: s.uidNext++, raw, flags: new Set(['\\Seen']), date: new Date() }); }
  }
  async verifySmtp(a: MailAccount) { this.check(a); if (this.failSmtp) throw Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' }); }
}
