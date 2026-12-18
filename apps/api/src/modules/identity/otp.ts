import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

/** Extra words for a mail: the business name; for feedback updates (N11) the ticket title and its new status. */
export interface MailMeta { business?: string; title?: string; status?: string }

/** OtpSender port: plug SMS/email providers (the tenant-independent platform sender) behind this. */
export interface OtpSender {
  /** `code` is the 6-digit code, or the link for 'team_invite' / 'feedback_update'. `meta.business`: the business name, where there is one. */
  send(to: { email?: string | null; mobile?: string | null }, code: string, purpose: string, meta?: MailMeta): Promise<void>;
}

/** Dev-only sender: prints the code to the server log. Never use in production. */
export class ConsoleOtpSender implements OtpSender {
  async send(to: { email?: string | null; mobile?: string | null }, code: string, purpose: string): Promise<void> {
    console.log(`[dev-otp] ${purpose} → ${to.email ?? to.mobile}: ${code}`);
  }
}

export const generateOtp = (): string => String(randomInt(0, 1_000_000)).padStart(6, '0');

export const hashOtp = (code: string, secret: string): string => createHmac('sha256', secret).update(code).digest('hex');

export function otpMatches(code: string, hash: string, secret: string): boolean {
  const a = Buffer.from(hashOtp(code, secret));
  const b = Buffer.from(hash);
  return a.length === b.length && timingSafeEqual(a, b);
}
