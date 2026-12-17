// Unit tests: TOTP against RFC 6238's published SHA-1 vectors, base32, drift window, backup codes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { base32Decode, base32Encode, newBackupCodes, newTotpSecret, otpauthUri, totpAt, verifyTotp } from './totp.js';

test('TOTP: RFC 6238 SHA-1 vectors (8-digit values, last 6 digits), base32 round trip, ±1 step only', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(base32Decode(secret).toString(), '12345678901234567890');
  // RFC 6238 appendix B (SHA1): 59 -> 94287082, 1111111109 -> 07081804, 1234567890 -> 89005924, 2000000000 -> 69279037
  for (const [t, want] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [2000000000, '279037']] as const) assert.equal(totpAt(secret, t * 1000), want);
  const now = 1_800_000_000_000;
  const s2 = newTotpSecret();
  assert.equal(base32Decode(s2).length, 20);
  assert.ok(verifyTotp(s2, totpAt(s2, now), now));
  assert.ok(verifyTotp(s2, totpAt(s2, now - 30_000), now));
  assert.ok(verifyTotp(s2, totpAt(s2, now + 30_000), now));
  assert.equal(verifyTotp(s2, totpAt(s2, now - 90_000), now), false);
  assert.equal(verifyTotp(s2, 'abcdef', now), false);
  assert.equal(verifyTotp(s2, '12345', now), false);
  assert.match(otpauthUri(s2, 'owner@example.com'), /^otpauth:\/\/totp\/One%20Admin:owner%40example\.com\?secret=[A-Z2-7]+&issuer=One\+Admin/);
  const codes = newBackupCodes();
  assert.equal(new Set(codes).size, 10);
  assert.ok(codes.every((c) => /^[a-z2-9]{4}-[a-z2-9]{4}$/.test(c)));
});
