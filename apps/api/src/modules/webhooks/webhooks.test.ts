// Unit tests (no database): SSRF address rules and signature format.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { assertPublicUrl, isPublicIp } from './safety.js';
import { sign } from './delivery.js';

test('isPublicIp: private, loopback, link-local, metadata, mapped and reserved ranges are refused', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', 'not-an-ip']) assert.equal(isPublicIp(ip), false, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '65.21.58.10', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPublicIp(ip), true, ip);
});

test('assertPublicUrl: https only, no credentials, no internal names, resolution must be public', async () => {
  const pub = async () => ['93.184.216.34'];
  const priv = async () => ['93.184.216.34', '10.0.0.5']; // one private answer is enough to refuse (rebinding tricks)
  assert.equal((await assertPublicUrl('https://hooks.example.com/a?b=1', pub)).hostname, 'hooks.example.com');
  for (const bad of ['http://hooks.example.com', 'ftp://x.com', 'https://user:pw@hooks.example.com', 'https://localhost/x', 'https://a.localhost', 'https://svc.internal/x',
    'https://127.0.0.1/x', 'https://[::1]/x', 'https://169.254.169.254/latest', 'https://10.0.0.1', 'javascript:alert(1)', 'not a url', '']) {
    await assert.rejects(assertPublicUrl(bad, pub), Error, bad);
  }
  await assert.rejects(assertPublicUrl('https://rebind.example.com', priv), /not publicly reachable/);
  await assert.rejects(assertPublicUrl('https://nx.example.com', async () => { throw new Error('ENOTFOUND'); }), /does not resolve/);
});

test('sign: t=<ts>,v1=hmac_sha256(secret, "<ts>.<body>")', () => {
  const header = sign('whsec_abc', '{"a":1}', 1700000000);
  assert.equal(header, `t=1700000000,v1=${createHmac('sha256', 'whsec_abc').update('1700000000.{"a":1}').digest('hex')}`);
  assert.notEqual(sign('whsec_other', '{"a":1}', 1700000000), header);
});
