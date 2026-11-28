import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

/** OtpSender port: plug SMS/email providers (the tenant-independent platform sender) behind this. */
export interface OtpSender {
  send(to: { email?: string | null; mobile?: string | null }, code: string, purpose: string): Promise<void>;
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
