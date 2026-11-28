import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, keyFromEnv, signToken, verifyToken, TokenError } from './tokens.js';
import { contextFromClaims } from './context.js';

const core = generateKeyPair();
const other = generateKeyPair();
const claims = { iss: 'core', aud: 'orders', sub: 'user:u1', tid: 't1', uid: 'u1', roles: ['owner'], mode: 'full' as const };

test('tokens: a core token verifies for its app and yields the tenant context', () => {
  const c = verifyToken(core.publicKey, signToken(core.privateKey, claims), { aud: 'orders', iss: 'core' });
  assert.equal(c.tid, 't1');
  assert.deepEqual(contextFromClaims(c), { tenantId: 't1', userId: 'u1', roles: ['owner'], perms: [], mode: 'full', caller: 'user:u1', scopes: [] });
});

test('tokens: wrong audience, wrong issuer, wrong key, expired, tampered and alg tricks are refused', () => {
  const t = signToken(core.privateKey, claims);
  assert.throws(() => verifyToken(core.publicKey, t, { aud: 'inventory' }), /wrong audience/);
  assert.throws(() => verifyToken(core.publicKey, t, { aud: 'orders', iss: 'app:x' }), /wrong issuer/);
  assert.throws(() => verifyToken(other.publicKey, t, { aud: 'orders' }), /bad signature/);
  assert.throws(() => verifyToken(core.publicKey, signToken(core.privateKey, claims, -60), { aud: 'orders' }), /expired/);

  const [h, b, s] = t.split('.') as [string, string, string];
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b, 'base64url').toString()), tid: 't2' })).toString('base64url');
  assert.throws(() => verifyToken(core.publicKey, `${h}.${forged}.${s}`, { aud: 'orders' }), /bad signature/);

  const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  assert.throws(() => verifyToken(core.publicKey, `${none}.${b}.`, { aud: 'orders' }), TokenError);
  assert.throws(() => verifyToken(core.publicKey, 'garbage', { aud: 'orders' }), /malformed/);
});

test('tokens: issuer can be checked with a predicate (app callers)', () => {
  const t = signToken(core.privateKey, { iss: 'app:orders', aud: 'core', sub: 'app:orders', tid: 't1' });
  assert.equal(verifyToken(core.publicKey, t, { aud: 'core', iss: (i) => i.startsWith('app:') }).sub, 'app:orders');
});

test('keyFromEnv: PEM, PEM with literal \\n, and base64 of the PEM all give the same key', () => {
  const k = generateKeyPair();
  for (const v of [k.publicKey, k.publicKey.replace(/\n/g, '\\n'), Buffer.from(k.publicKey).toString('base64')]) assert.equal(keyFromEnv(v).trim(), k.publicKey.trim());
});
