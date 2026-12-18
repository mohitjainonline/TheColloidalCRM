import nodemailer from 'nodemailer';
import type { MailMeta, OtpSender } from './otp.js';

/**
 * The platform's email sender (owner's choice 2026-12-13: Gmail SMTP). Sends the email verification code and team
 * invites. Gmail: host smtp.gmail.com, port 465 (TLS), the Gmail address as user and a Google "App password" (needs
 * 2-step verification on that Google account). Gmail allows about 500 emails a day (Workspace about 2000).
 */
export interface SmtpConfig { host: string; port: number; user: string; pass: string; from?: string }
type Transport = { sendMail(m: { from: string; to: string; subject: string; text: string; html: string }): Promise<unknown> };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export function composeMail(code: string, purpose: string, meta?: MailMeta): { subject: string; text: string; html: string } {
  if (purpose === 'feedback_update') {
    const t = meta?.title ?? 'your message';
    const subject = meta?.status === 'done' ? `Done: ${t}` : `Reply from the One team: ${t}`;
    const what = meta?.status === 'done' ? 'what you asked for is ready in One' : 'the One team replied to your message';
    const text = `Hello,\n\n${what}: "${t}".\n\nOpen it here:\n${code}\n\n— One by The Colloidal`;
    const html = `<p>Hello,</p><p>${esc(what)}: <b>${esc(t)}</b>.</p><p><a href="${esc(code)}" style="display:inline-block;padding:10px 18px;background:#111;color:#fff;border-radius:8px;text-decoration:none">Open</a></p><p style="color:#666">— One by The Colloidal</p>`;
    return { subject, text, html };
  }
  if (purpose === 'team_invite') {
    const who = meta?.business ? `${meta.business} has` : 'A business has';
    const subject = meta?.business ? `Join ${meta.business} on One` : 'You are invited to a team on One';
    const text = `${who} added you to their team on One.\n\nOpen this link to join (it works once and expires in a few days):\n${code}\n\nIf you did not expect this, ignore this email.\n\n— One by The Colloidal`;
    const html = `<p>${esc(who)} added you to their team on <b>One</b>.</p><p><a href="${esc(code)}" style="display:inline-block;padding:10px 18px;background:#111;color:#fff;border-radius:8px;text-decoration:none">Join the team</a></p><p style="color:#666">Or open: ${esc(code)}<br>The link works once and expires in a few days. If you did not expect this, ignore this email.</p><p style="color:#666">— One by The Colloidal</p>`;
    return { subject, text, html };
  }
  const subject = `${code} is your One code`;
  const text = `Your One verification code is ${code}.\nIt expires in 10 minutes. Do not share it with anyone.\n\n— One by The Colloidal`;
  const html = `<p>Your One verification code is</p><p style="font-size:28px;letter-spacing:4px"><b>${esc(code)}</b></p><p style="color:#666">It expires in 10 minutes. Do not share it with anyone.</p><p style="color:#666">— One by The Colloidal</p>`;
  return { subject, text, html };
}

export class SmtpMailer implements OtpSender {
  private t: Transport;
  constructor(private c: SmtpConfig, transport?: Transport) {
    this.t = transport ?? nodemailer.createTransport({ host: c.host, port: c.port, secure: c.port === 465, auth: { user: c.user, pass: c.pass },
      connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000 });
  }
  async send(to: { email?: string | null; mobile?: string | null }, code: string, purpose: string, meta?: MailMeta): Promise<void> {
    if (!to.email) return;   // SMS is not set up; email only
    const m = composeMail(code, purpose, meta);
    await this.t.sendMail({ from: this.c.from ?? `One by The Colloidal <${this.c.user}>`, to: to.email, ...m });
  }
}
