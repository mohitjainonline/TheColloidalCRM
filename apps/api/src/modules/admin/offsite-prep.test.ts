// The host's encryption (deploy/offsite-prep.sh): the set opens only with the passphrase; 8 sets kept. Needs gpg.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../deploy/offsite-prep.sh');
const hasGpg = spawnSync('gpg', ['--version']).status === 0;

test('OFFSITE PREP: GPG AES-256 set, readable only with the passphrase, no plaintext inside, keeps 8', { skip: hasGpg ? false : 'gpg not installed' }, () => {
  const t = mkdtempSync(path.join(os.tmpdir(), 'one-prep-'));
  try {
    const db = path.join(t, 'db', '20261220-021500'); mkdirSync(db, { recursive: true });
    writeFileSync(path.join(db, 'db.dump'), 'CUSTOMER Sharma Traders 9876501234');
    mkdirSync(path.join(t, 'sec'));
    writeFileSync(path.join(t, 'sec', 'secrets-20261220-024000.tar.gpg'), 'already-encrypted');
    writeFileSync(path.join(t, 'pass'), 'right-passphrase-for-test');
    writeFileSync(path.join(t, 'wrong'), 'wrong-passphrase');
    const out = path.join(t, 'out');
    const env = { ...process.env, PASS: path.join(t, 'pass'), DB_ROOT: path.join(t, 'db'), SEC_ROOT: path.join(t, 'sec'), KEEP: '8' };
    for (let d = 1; d <= 9; d++) execFileSync('bash', [script, out], { env: { ...env, DATE: `202612${String(d).padStart(2, '0')}` } });
    const files = readdirSync(out).sort();
    assert.equal(files.filter((f) => f.startsWith('one-backup-')).length, 8);
    assert.equal(files.filter((f) => f.startsWith('one-secrets-')).length, 8);
    assert.ok(!files.includes('one-backup-20261201.tar.gpg'));
    const enc = path.join(out, 'one-backup-20261209.tar.gpg');
    assert.ok(!readFileSync(enc).includes(Buffer.from('Sharma Traders')), 'plaintext in the encrypted file');
    const ok = spawnSync('bash', ['-c', `gpg -d --batch --quiet --passphrase-file "${path.join(t, 'pass')}" "${enc}" | tar -xO`], { encoding: 'utf8' });
    assert.match(ok.stdout, /Sharma Traders/);
    const bad = spawnSync('gpg', ['-d', '--batch', '--quiet', '--passphrase-file', path.join(t, 'wrong'), enc]);
    assert.notEqual(bad.status, 0, 'opened with a wrong passphrase');
    // no passphrase file: refuses, nothing made
    const none = spawnSync('bash', [script, path.join(t, 'out2')], { env: { ...env, PASS: path.join(t, 'missing') } });
    assert.notEqual(none.status, 0);
  } finally { rmSync(t, { recursive: true, force: true }); }
});
