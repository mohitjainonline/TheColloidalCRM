// N13 host scripts (needs gpg + python3): redact-logs.py cuts secrets and personal data; logs-prep.sh makes one day's
// cleaned + encrypted logs (only the passphrase opens it, newest 3 kept); offsite-archive.sh archives every backup once;
// the daily cleanup of offsite-prep.sh never deletes the archive.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const deploy = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../deploy');
const hasTools = spawnSync('gpg', ['--version']).status === 0 && spawnSync('python3', ['--version']).status === 0;
const skip = hasTools ? false : 'gpg / python3 not installed';

const SAMPLE = [
  '{"level":30,"time":1797085272732,"pid":1,"reqId":"f01ea377-effb-4840-8e34-b134541828b8","req":{"method":"GET","url":"/v1/data-stores/google/callback?state=77afbea6&code=4%2F0AUn6Hd-Jr6MRX5ON7qFi_gYh4M3iBzn2GmyF0aCwk1mx4nBT2&scope=x"},"msg":"incoming request"}',
  'Authorization: Bearer EAAGm0PX4ZCpsBAKZCabc123def456ghi789',
  'user ravi.kumar@example.com phone +91 98765 01234 and 9876501234 called; total 1234.56',
  '{"password":"hunter2-secret","apiKey":"sk-abcdef1234567890abcdef1234567890","note":"ok","from":"919810000002"}',
  'pay link https://one.thecolloidal.com/pay/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIjKlMnOpQrStUv',
  'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U done',
  'set-cookie: one_rt=8f1c2b; Path=/; cookie=abc',
  'x-admin-session: 1234abcd5678efgh'
].join('\n') + '\n';
const SECRETS = ['4%2F0AUn6Hd', 'EAAGm0PX4ZCps', 'ravi.kumar@example.com', '98765 01234', '9876501234', 'hunter2-secret', 'sk-abcdef1234567890',
  '919810000002', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789', 'eyJhbGciOiJIUzI1NiJ9', '8f1c2b', '1234abcd5678efgh'];

test('REDACT: query strings, tokens, keys, cookies, JWTs, e-mails and phones are cut; ids, times and amounts stay', { skip }, () => {
  const out = execFileSync('python3', ['-I', path.join(deploy, 'redact-logs.py')], { input: SAMPLE, encoding: 'utf8' });
  for (const s of SECRETS) assert.ok(!out.includes(s), `left in: ${s}`);
  for (const keep of ['f01ea377-effb-4840-8e34-b134541828b8', '1797085272732', '/v1/data-stores/google/callback?[cut]', 'one.thecolloidal.com/pay/', '1234.56', '"note":"ok"', 'incoming request'])
    assert.ok(out.includes(keep), `lost: ${keep}`);
  assert.equal(out.split('\n').length, SAMPLE.split('\n').length);
});

test('LOGS PREP: one encrypted, cleaned file per day; opens only with the passphrase; newest 3 kept; no passphrase → refused', { skip }, () => {
  const t = mkdtempSync(path.join(os.tmpdir(), 'one-logs-'));
  try {
    mkdirSync(path.join(t, 'src')); mkdirSync(path.join(t, 'reports'));
    writeFileSync(path.join(t, 'src', 'crm-api.log'), SAMPLE);
    writeFileSync(path.join(t, 'src', 'crm-app-leads.log'), 'lead from priya@example.org +919811122233\n');
    writeFileSync(path.join(t, 'reports', 'errors-20261218.md'), '# Error digest\nwarn token=abcdefghijklmnop1234 ok\n');
    writeFileSync(path.join(t, 'pass'), 'right-passphrase-for-test'); writeFileSync(path.join(t, 'wrong'), 'wrong-passphrase');
    const out = path.join(t, 'out');
    const env = { ...process.env, PASS: path.join(t, 'pass'), LOG_SOURCE_DIR: path.join(t, 'src'), DIGEST_DIR: path.join(t, 'reports'), KEEP: '3' };
    for (let d = 14; d <= 18; d++) execFileSync('bash', [path.join(deploy, 'logs-prep.sh'), out], { env: { ...env, DATE: `202612${d}` } });
    const files = readdirSync(out).sort();
    assert.deepEqual(files, ['one-logs-20261216.tar.gz.gpg', 'one-logs-20261217.tar.gz.gpg', 'one-logs-20261218.tar.gz.gpg']);
    const enc = path.join(out, 'one-logs-20261218.tar.gz.gpg');
    assert.ok(!readFileSync(enc).includes(Buffer.from('incoming request')), 'plaintext in the encrypted file');
    const opened = spawnSync('bash', ['-c', `gpg -d --batch --quiet --passphrase-file "${path.join(t, 'pass')}" "${enc}" | tar -xzO`], { encoding: 'utf8' });
    assert.equal(opened.status, 0, opened.stderr);
    assert.match(opened.stdout, /incoming request/);
    assert.match(opened.stdout, /Error digest/);
    for (const s of [...SECRETS, 'priya@example.org', '919811122233', 'abcdefghijklmnop1234']) assert.ok(!opened.stdout.includes(s), `left in the logs: ${s}`);
    const list = spawnSync('bash', ['-c', `gpg -d --batch --quiet --passphrase-file "${path.join(t, 'pass')}" "${enc}" | tar -tz`], { encoding: 'utf8' }).stdout;
    for (const f of ['crm-api.log', 'crm-app-leads.log', 'errors-20261218.md', 'README.txt']) assert.ok(list.includes(f), f);
    assert.notEqual(spawnSync('gpg', ['-d', '--batch', '--quiet', '--passphrase-file', path.join(t, 'wrong'), enc]).status, 0, 'opened with a wrong passphrase');
    assert.notEqual(spawnSync('bash', [path.join(deploy, 'logs-prep.sh'), path.join(t, 'out2')], { env: { ...env, PASS: path.join(t, 'missing') } }).status, 0);
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('ARCHIVE: all server backups in one encrypted file, newest archive kept; the daily set cleanup never deletes it', { skip }, () => {
  const t = mkdtempSync(path.join(os.tmpdir(), 'one-arch-'));
  try {
    for (const ts of ['20261201-021500', '20261202-021500', '20261203-021500']) {
      mkdirSync(path.join(t, 'db', ts), { recursive: true }); writeFileSync(path.join(t, 'db', ts, 'db.dump'), `DUMP ${ts} Sharma Traders`);
    }
    mkdirSync(path.join(t, 'sec')); writeFileSync(path.join(t, 'sec', 'secrets-20261203-024000.tar.gpg'), 'already-encrypted');
    writeFileSync(path.join(t, 'pass'), 'right-passphrase-for-test');
    const out = path.join(t, 'out');
    const env = { ...process.env, PASS: path.join(t, 'pass'), DB_ROOT: path.join(t, 'db'), SEC_ROOT: path.join(t, 'sec') };
    execFileSync('bash', [path.join(deploy, 'offsite-archive.sh'), out], { env: { ...env, DATE: '20261217' } });
    execFileSync('bash', [path.join(deploy, 'offsite-archive.sh'), out], { env: { ...env, DATE: '20261218' } });
    assert.deepEqual(readdirSync(out).filter((f) => f.includes('archive')), ['one-backup-archive-20261218.tar.gpg']);
    const enc = path.join(out, 'one-backup-archive-20261218.tar.gpg');
    assert.ok(!readFileSync(enc).includes(Buffer.from('Sharma Traders')));
    const list = spawnSync('bash', ['-c', `gpg -d --batch --quiet --passphrase-file "${path.join(t, 'pass')}" "${enc}" | tar -t`], { encoding: 'utf8' }).stdout;
    for (const ts of ['20261201-021500', '20261202-021500', '20261203-021500']) assert.ok(list.includes(`db/${ts}/db.dump`), ts);
    // daily sets with KEEP=1: the archive (one-backup-archive-…) must survive the cleanup of one-backup-<date>
    for (const d of ['20261219', '20261220']) execFileSync('bash', [path.join(deploy, 'offsite-prep.sh'), out], { env: { ...env, KEEP: '1', DATE: d } });
    assert.deepEqual(readdirSync(out).sort(), ['one-backup-20261220.tar.gpg', 'one-backup-archive-20261218.tar.gpg', 'one-secrets-20261220.tar.gpg']);
  } finally { rmSync(t, { recursive: true, force: true }); }
});
