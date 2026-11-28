import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { SecretVault } from './vault.js';

const key = () => randomBytes(32).toString('base64');

test('encrypt/decrypt roundtrip', () => {
  const v = new SecretVault(key());
  const { data, keyVersion } = v.encrypt('sk-test-123', 't1:c1');
  assert.equal(v.decrypt(data, keyVersion, 't1:c1'), 'sk-test-123');
});

test('ciphertext does not contain plaintext and differs each time', () => {
  const v = new SecretVault(key());
  const a = v.encrypt('secret').data;
  const b = v.encrypt('secret').data;
  assert.ok(!a.includes(Buffer.from('secret')));
  assert.notDeepEqual(a, b);
});

test('wrong AAD (another tenant) fails', () => {
  const v = new SecretVault(key());
  const { data, keyVersion } = v.encrypt('secret', 'tenantA:c1');
  assert.throws(() => v.decrypt(data, keyVersion, 'tenantB:c1'));
});

test('tampering fails', () => {
  const v = new SecretVault(key());
  const { data, keyVersion } = v.encrypt('secret');
  data[data.length - 1] = (data[data.length - 1]! ^ 1) & 0xff;
  assert.throws(() => v.decrypt(data, keyVersion));
});

test('rotation: old key still decrypts', () => {
  const k1 = key();
  const old = new SecretVault(k1, 1).encrypt('secret');
  const rotated = new SecretVault(key(), 2, { 1: k1 });
  assert.equal(rotated.decrypt(old.data, old.keyVersion), 'secret');
});

test('rejects bad key length', () => {
  assert.throws(() => new SecretVault('c2hvcnQ='));
});
