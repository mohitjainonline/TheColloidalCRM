import { randomBytes } from 'node:crypto';
import pg from 'pg';
import mysql from 'mysql2/promise';
import mssql from 'mssql';
import { MongoClient } from 'mongodb';
import type { StoreConfig } from '../store/types.js';
import { FakeGoogleSheets } from './fake-google-sheets.js';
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

/** A throw-away SQL Server database (needs MSSQL_TEST_URL, e.g. mssql://sa:pw@127.0.0.1:31433/master?tls=require). */
export async function scratchMssql(label = 'eng'): Promise<{ url: string; drop(): Promise<void> }> {
  const base = process.env.MSSQL_TEST_URL;
  if (!base) throw new Error('MSSQL_TEST_URL is not set');
  const name = `${label}_${randomBytes(6).toString('hex')}`;
  const u = new URL(base);
  const admin = async (sql: string) => {
    const p = await new mssql.ConnectionPool({ server: u.hostname, port: Number(u.port || 1433), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: 'master',
      options: { encrypt: u.searchParams.get('tls') !== 'off', trustServerCertificate: true } }).connect();
    try { await p.request().batch(sql); } finally { await p.close(); }
  };
  await admin(`CREATE DATABASE [${name}]`);
  u.pathname = `/${name}`;
  return { url: u.toString(), drop: () => admin(`IF DB_ID(N'${name}') IS NOT NULL BEGIN ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${name}]; END`) };
}

/** A throw-away MongoDB database on a replica set (needs MONGO_TEST_URL, e.g. mongodb://127.0.0.1:37017/?replicaSet=rs0). */
export async function scratchMongo(label = 'eng'): Promise<{ url: string; drop(): Promise<void> }> {
  const base = process.env.MONGO_TEST_URL;
  if (!base) throw new Error('MONGO_TEST_URL is not set');
  const name = `${label}_${randomBytes(6).toString('hex')}`;
  const u = new URL(base); u.pathname = `/${name}`;
  return { url: u.toString(), drop: async () => { const c = new MongoClient(base); try { await c.connect(); await c.db(name).dropDatabase(); } finally { await c.close(); } } };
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
export { FakeGoogleSheets };

/**
 * The engines an app's tests run on (R4+): Postgres (needs DATABASE_OWNER_URL), MySQL (MYSQL_TEST_URL), SQL Server
 * (MSSQL_TEST_URL), MongoDB on a replica set (MONGO_TEST_URL) and a Google Sheet
 * on an in-memory Google (always). `config()` makes a fresh, empty store and registers its removal in `cleanup`.
 * Pass `storeOptions` to StoreManager so a Sheets store talks to the in-memory Google.
 */
export function testEngines(cleanup: (() => Promise<void>)[]) {
  const google = new FakeGoogleSheets();
  const tls = (uri: string) => ({ uri, ssl: { rejectUnauthorized: false } });
  const my = process.env.MYSQL_TEST_URL;
  const engines: { name: 'postgres' | 'mysql' | 'sheets' | 'mssql' | 'mongodb'; skip: string | false; config: () => Promise<StoreConfig> }[] = [
    { name: 'postgres', skip: hasDatabase ? false : 'no DATABASE_OWNER_URL', config: async () => {
      const db = await scratchDatabase('eng'); cleanup.push(db.drop);
      return { id: db.url, engine: 'postgres', connection: db.url };
    } },
    { name: 'mysql', skip: my ? false : 'no MYSQL_TEST_URL', config: async () => {
      const name = `eng_${randomBytes(6).toString('hex')}`;
      const a = await mysql.createConnection(tls(my!)); await a.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`); await a.end();
      cleanup.push(async () => { const c = await mysql.createConnection(tls(my!)); await c.query(`DROP DATABASE IF EXISTS \`${name}\``); await c.end(); });
      const u = new URL(my!); u.pathname = `/${name}`;
      return { id: u.toString(), engine: 'mysql', connection: tls(u.toString()) as unknown as string };
    } },
    { name: 'mssql', skip: process.env.MSSQL_TEST_URL ? false : 'no MSSQL_TEST_URL', config: async () => {
      const db = await scratchMssql('eng'); cleanup.push(db.drop);
      return { id: db.url, engine: 'mssql', connection: db.url };
    } },
    { name: 'mongodb', skip: process.env.MONGO_TEST_URL ? false : 'no MONGO_TEST_URL', config: async () => {
      const db = await scratchMongo('eng'); cleanup.push(db.drop);
      return { id: db.url, engine: 'mongodb', connection: db.url };
    } },
    { name: 'sheets', skip: false, config: async () => {
      const id = google.create(`eng-${randomBytes(4).toString('hex')}`);
      return { id, engine: 'sheets', connection: { spreadsheetId: id, accessToken: 'at-test' } as unknown as string };
    } }
  ];
  // TEST_ENGINES=postgres,mysql (any subset) runs only those; the others are reported as skipped
  const only = (process.env.TEST_ENGINES ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  for (const e of engines) if (only.length && !only.includes(e.name) && !e.skip) e.skip = `TEST_ENGINES=${only.join(',')}`;
  return { engines, google, storeOptions: { sheetsClient: { fetch: google.fetch, sleep: async () => {}, retries: 2 } } };
}
