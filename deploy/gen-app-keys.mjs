#!/usr/bin/env node
// Creates the keys apps and core use to trust each other, in the secrets file (default /data/crm.env). Idempotent.
//   node deploy/gen-app-keys.mjs                      # core keys only (no app containers yet)
//   node deploy/gen-app-keys.mjs hello customers      # keys for these apps (existing keys are kept)
//   ENV_FILE=/tmp/test.env node deploy/gen-app-keys.mjs hello
// Writes: CORE_SIGNING_KEY / CORE_PUBLIC_KEY (once), APP_KEY_<SLUG> (the app's private key, base64 PEM), and APP_PUBLIC_KEYS
// (slug=<base64 public key>,...). Values are never printed. Afterwards run deploy/backup-secrets.sh (the secrets changed).
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const file = process.env.ENV_FILE ?? '/data/crm.env';
const slugs = process.argv.slice(2);
if (slugs.some((s) => !/^[a-z][a-z0-9-]{1,30}$/.test(s))) { console.error('usage: node deploy/gen-app-keys.mjs [app-slug...]   (no slug: core keys only)'); process.exit(2); }

const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [];
const get = (k) => { const l = lines.find((x) => x.startsWith(`${k}=`)); return l === undefined ? undefined : l.slice(k.length + 1); };
const set = (k, v) => { const i = lines.findIndex((x) => x.startsWith(`${k}=`)); if (i >= 0) lines[i] = `${k}=${v}`; else { if (lines.at(-1) === '') lines.pop(); lines.push(`${k}=${v}`, ''); } };
const b64 = (s) => Buffer.from(s).toString('base64');
const pem = (v) => (v.includes('BEGIN') ? v.replace(/\\n/g, '\n') : Buffer.from(v, 'base64').toString('utf8'));
const pair = () => { const k = generateKeyPairSync('ed25519'); return { priv: k.privateKey.export({ type: 'pkcs8', format: 'pem' }), pub: k.publicKey.export({ type: 'spki', format: 'pem' }) }; };
const done = [];

// core's signing key (gateway, internal calls, event delivery) and the public half the apps need
let core = get('CORE_SIGNING_KEY');
if (!core) { const k = pair(); core = b64(k.priv); set('CORE_SIGNING_KEY', core); done.push('CORE_SIGNING_KEY (new)'); }
set('CORE_PUBLIC_KEY', b64(createPublicKey(createPrivateKey(pem(core))).export({ type: 'spki', format: 'pem' })));

const pubs = new Map((get('APP_PUBLIC_KEYS') ?? '').split(',').filter(Boolean).map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
for (const slug of slugs) {
  const name = `APP_KEY_${slug.toUpperCase().replace(/-/g, '_')}`;
  let priv = get(name);
  if (!priv) { priv = b64(pair().priv); set(name, priv); done.push(`${name} (new)`); }
  pubs.set(slug, b64(createPublicKey(createPrivateKey(pem(priv))).export({ type: 'spki', format: 'pem' })));
}
set('APP_PUBLIC_KEYS', [...pubs].map(([s, k]) => `${s}=${k}`).join(','));

const tmp = `${file}.tmp-${process.pid}`;
writeFileSync(tmp, lines.join('\n'), { mode: 0o600 });
renameSync(tmp, file);
chmodSync(file, 0o600);
console.log(`${file}: ${done.length ? done.join(', ') : 'no new keys'}; APP_PUBLIC_KEYS has ${pubs.size} app(s). Now run deploy/backup-secrets.sh.`);
