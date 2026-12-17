import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * 2-step codes from an authenticator app (Google Authenticator, Microsoft Authenticator, Authy…): RFC 6238 TOTP,
 * HMAC-SHA1, 6 digits, 30-second steps, the step before and after also accepted (clock drift). Node's crypto only.
 */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export const newTotpSecret = (): string => base32Encode(randomBytes(20));

export function totpAt(secret: string, timeMs: number, step = 30): string {
  const counter = Math.floor(timeMs / 1000 / step);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const o = h[h.length - 1]! & 15;
  const code = ((h[o]! & 127) << 24 | h[o + 1]! << 16 | h[o + 2]! << 8 | h[o + 3]!) % 1_000_000;
  return String(code).padStart(6, '0');
}

/** True when `code` is the code of now, or of the step just before or after. */
export function verifyTotp(secret: string, code: string, timeMs = Date.now()): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  for (const d of [-1, 0, 1]) {
    const want = Buffer.from(totpAt(secret, timeMs + d * 30_000));
    if (timingSafeEqual(want, Buffer.from(code))) return true;
  }
  return false;
}

/** What the authenticator app reads from the QR code. */
export function otpauthUri(secret: string, account: string, issuer = 'One Admin'): string {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?${new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: '6', period: '30' })}`;
}

/** Ten one-time backup codes like 4f7k-9q2m (for a lost phone). */
export function newBackupCodes(n = 10): string[] {
  const alpha = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: n }, () => {
    const b = randomBytes(8); let s = '';
    for (let i = 0; i < 8; i++) s += alpha[b[i]! % alpha.length];
    return `${s.slice(0, 4)}-${s.slice(4)}`;
  });
}
