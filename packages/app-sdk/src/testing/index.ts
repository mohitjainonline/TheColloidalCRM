import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { signToken, type KeyInput } from '../auth/tokens.js';

/** Test helpers for apps built on the SDK. Not for production code. */

export const hasDatabase = Boolean(process.env.DATABASE_OWNER_URL);

/** A throw-away database on the test server (needs DATABASE_OWNER_URL with CREATEDB). */
export async function scratchDatabase(label: string): Promise<{ url: string; drop(): Promise<void> }> {
  const owner = process.env.DATABASE_OWNER_URL;
  if (!owner) throw new Error('DATABASE_OWNER_URL is not set');
  const name = `t_${label.replace(/[^a-z0-9_]/gi, '').toLowerCase()}_${randomBytes(4).toString('hex')}`;
  const admin = async (sql: string) => { const c = new pg.Client(owner); await c.connect(); try { await c.query(sql); } finally { await c.end(); } };
  await admin(`CREATE DATABASE ${name}`);
  const u = new URL(owner); u.pathname = `/${name}`;
  return { url: u.toString(), drop: () => admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`) };
}

/** What core's gateway would send for a person using the app. */
export function userToken(corePrivateKey: KeyInput, o: { app: string; tenantId: string; userId?: string; roles?: string[]; perms?: string[]; mode?: 'full' | 'read_only' }): string {
  const uid = o.userId ?? 'user-1';
  return signToken(corePrivateKey, { iss: 'core', aud: o.app, sub: `user:${uid}`, tid: o.tenantId, uid, roles: o.roles ?? ['owner'], perms: o.perms ?? ['*'], mode: o.mode ?? 'full' });
}

/** What core's event bus would send when delivering an event. */
export function coreToken(corePrivateKey: KeyInput, o: { app: string; tenantId: string }): string {
  return signToken(corePrivateKey, { iss: 'core', aud: o.app, sub: 'core', tid: o.tenantId, mode: 'full' });
}

/** The records contract (R1): what every engine must do the same way; adapters' tests run it on their engine. */
export { recordsContract, contractSchema, type ContractCase, type ContractTx } from '../records/contract.js';
export { FakeGoogleSheets } from './fake-google-sheets.js';
