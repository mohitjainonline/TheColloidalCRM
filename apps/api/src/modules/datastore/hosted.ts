import { randomBytes, randomUUID } from 'node:crypto';
import pg, { type ClientConfig } from 'pg';
import type { Pool } from '@crm/db';
import { AppError, SecretVault } from '@crm/shared';

/**
 * Hosted (platform starter) stores: one database AND one login role per workspace on the platform's Postgres, for apps in
 * their own containers when the workspace has no database of its own. Same model as a customer database (one tenant per
 * database, the app migrates its own prefixed tables), except that we run it: backups (deploy/backup.sh dumps every ws_*
 * database and the roles), export, size reporting.
 *
 * Isolation: the role owns only its database, has no CREATEDB/CREATEROLE/superuser, a connection limit and timeouts, and
 * PUBLIC has no CONNECT on any workspace database nor on the platform database (migration 013), so a hosted role cannot
 * open anyone else's database. Connections run on the internal network (app container -> postgres), without TLS.
 *
 * Two logins per workspace (P21): `ws_<id>` owns the database and is used ONLY for migrations (DDL); `ws_<id>_rt` is what
 * the apps run with: it can read and write rows of every table (now and future ones, through default privileges) but
 * cannot create, alter or drop anything. A bug or an injection in an app can therefore never drop a table.
 */
export interface HostedConfig { enabled: boolean; ownerUrl?: string; host?: string; port?: number; limitMb: number }
export interface HostedRow { id: string; database_name: string; host: string; port: number; secret_enc: Buffer; key_version: number }
interface HostedCred { user: string; password: string; rtUser?: string; rtPassword?: string }

const nameFor = (tenantId: string) => {
  const n = `ws_${tenantId.replace(/-/g, '').toLowerCase()}`;
  if (!/^ws_[0-9a-f]{32}$/.test(n)) throw new Error('bad tenant id');
  return n;
};
const freshName = (tenantId: string, jobId: string) => {
  const n = `${nameFor(tenantId)}_${jobId.replace(/-/g, '').slice(0, 8).toLowerCase()}`;
  if (!/^ws_[0-9a-f]{32}_[0-9a-f]{8}$/.test(n)) throw new Error('bad job id');
  return n;
};

/** The connection to a hosted database on our internal network (no public-address rule, no TLS): a move's target. */
export function hostedMoveConfig(t: { host: string; port: number; database: string; user: string; password: string }): ClientConfig {
  return { host: t.host, port: t.port, database: t.database, user: t.user, password: t.password, ssl: false,
    connectionTimeoutMillis: 5000, statement_timeout: 120000, query_timeout: 120000, application_name: 'unified-crm-move' };
}

export class HostedStores {
  constructor(private d: { adminPool: Pool; vault: SecretVault; config: HostedConfig }) {}

  get enabled(): boolean { return !!(this.d.config.enabled && this.d.config.ownerUrl); }
  get limitMb(): number { return this.d.config.limitMb; }

  private target() {
    const u = new URL(this.d.config.ownerUrl!);
    return { host: this.d.config.host ?? u.hostname, port: this.d.config.port ?? Number(u.port || 5432) };
  }

  private async owner<T>(fn: (c: pg.Client) => Promise<T>, database?: string): Promise<T> {
    const u = new URL(this.d.config.ownerUrl!);
    if (database) u.pathname = `/${database}`;
    const c = new pg.Client({ connectionString: u.toString(), connectionTimeoutMillis: 5000 });
    await c.connect();
    try { return await fn(c); } finally { await c.end().catch(() => {}); }
  }

  /** DDL cannot take bind parameters: build it with format() (%I identifier, %L literal), then run it. */
  private static async ddl(c: pg.Client, fmt: string, ...args: string[]) {
    if (!args.length) { await c.query(fmt); return; }   // nothing to quote
    const sql = (await c.query<{ s: string }>(`SELECT format($1, ${args.map((_, i) => `$${i + 2}::text`).join(', ')}) AS s`, [fmt, ...args])).rows[0]!.s;
    await c.query(sql);
  }

  private cred(tenantId: string, r: HostedRow): HostedCred {
    return JSON.parse(this.d.vault.decrypt(r.secret_enc, r.key_version, `${tenantId}:${r.id}`)) as HostedCred;
  }

  /**
   * The runtime login of a hosted store, created when missing (stores made before P21 have only the owner login).
   * Grants: rows of every existing table and, through default privileges of the owner, of every table it creates later.
   */
  private async ensureRuntime(tenantId: string, r: HostedRow): Promise<HostedRow> {
    const cred = this.cred(tenantId, r);
    if (cred.rtUser && cred.rtPassword) return r;
    const lock = await this.d.adminPool.connect();
    try {
      await lock.query('SELECT pg_advisory_lock(hashtext($1))', [`hosted:${tenantId}`]);
      const now = (await this.row(tenantId))!;
      const c2 = this.cred(tenantId, now);
      if (c2.rtUser && c2.rtPassword) return now;
      const owner = now.database_name, rt = `${owner}_rt`;
      const password = randomBytes(24).toString('base64url');
      await this.owner(async (c) => {
        const exists = (await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [rt])).rowCount;
        await HostedStores.ddl(c, exists ? 'ALTER ROLE %I LOGIN PASSWORD %L' : 'CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', rt, password);
        await HostedStores.ddl(c, 'ALTER ROLE %I CONNECTION LIMIT 10', rt);
        await HostedStores.ddl(c, 'ALTER ROLE %I SET statement_timeout = %L', rt, '15s');
        await HostedStores.ddl(c, 'ALTER ROLE %I SET idle_in_transaction_session_timeout = %L', rt, '60s');
        await HostedStores.ddl(c, 'GRANT CONNECT ON DATABASE %I TO %I', owner, rt);
      });
      await this.owner(async (c) => {   // inside the workspace database
        await HostedStores.ddl(c, 'REVOKE CREATE ON SCHEMA public FROM PUBLIC');
        await HostedStores.ddl(c, 'GRANT USAGE ON SCHEMA public TO %I', rt);
        await HostedStores.ddl(c, 'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', rt);
        await HostedStores.ddl(c, 'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', rt);
        await HostedStores.ddl(c, 'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', owner, rt);
        await HostedStores.ddl(c, 'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I', owner, rt);
      }, owner);
      const { data, keyVersion } = this.d.vault.encrypt(JSON.stringify({ ...c2, rtUser: rt, rtPassword: password }), `${tenantId}:${now.id}`);
      await this.d.adminPool.query('UPDATE data_stores SET secret_enc=$2, key_version=$3, last_checked_at=now() WHERE id=$1', [now.id, data, keyVersion]);
      return (await this.row(tenantId))!;
    } finally {
      await lock.query('SELECT pg_advisory_unlock(hashtext($1))', [`hosted:${tenantId}`]).catch(() => {});
      lock.release();
    }
  }

  /** The hosted store for an app: runtime and migrator logins (the runtime one is created on first need). */
  async forApp(tenantId: string, existing?: HostedRow): Promise<{ row: HostedRow; connection: ClientConfig; migrator: ClientConfig }> {
    const row = await this.ensureRuntime(tenantId, existing ?? (await this.ensure(tenantId)));
    return { row, connection: this.clientConfig(tenantId, row), migrator: this.migratorConfig(tenantId, row) };
  }

  async row(tenantId: string): Promise<HostedRow | undefined> {
    return (await this.d.adminPool.query<HostedRow>(
      `SELECT id, database_name, host, port, secret_enc, key_version FROM data_stores
        WHERE tenant_id=$1 AND kind='hosted' AND app_slug IS NULL AND status <> 'disconnected' AND secret_enc IS NOT NULL`, [tenantId])).rows[0];
  }

  /** The workspace's hosted store, created on first need. Safe when called from several places at once. */
  async ensure(tenantId: string): Promise<HostedRow> {
    if (!this.enabled) throw new AppError(409, 'datastore_not_configured', 'Connect a database first (Settings, Your database).');
    const have = await this.row(tenantId);
    if (have) return have;
    const lock = await this.d.adminPool.connect();
    try {
      await lock.query('SELECT pg_advisory_lock(hashtext($1))', [`hosted:${tenantId}`]);
      const again = await this.row(tenantId);
      if (again) return again;
      const name = nameFor(tenantId);
      const password = randomBytes(24).toString('base64url');
      await this.owner(async (c) => {
        // DDL cannot take bind parameters: build it with format() (%I identifier, %L literal), then run it
        const ddl = async (fmt: string, ...args: string[]) => {
          const sql = (await c.query<{ s: string }>(`SELECT format($1, ${args.map((_, i) => `$${i + 2}::text`).join(', ')}) AS s`, [fmt, ...args])).rows[0]!.s;
          await c.query(sql);
        };
        const roleExists = (await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name])).rowCount;   // left over by an interrupted attempt
        await ddl(roleExists ? 'ALTER ROLE %I LOGIN PASSWORD %L' : 'CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', name, password);
        await ddl('ALTER ROLE %I CONNECTION LIMIT 10', name);
        await ddl('ALTER ROLE %I SET statement_timeout = %L', name, '15s');
        await ddl('ALTER ROLE %I SET idle_in_transaction_session_timeout = %L', name, '60s');
        if (!(await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await ddl('CREATE DATABASE %I OWNER %I', name, name);
        await ddl('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', name);
        await ddl('GRANT CONNECT, TEMPORARY ON DATABASE %I TO %I', name, name);
      });
      const id = randomUUID(); const t = this.target();
      const { data, keyVersion } = this.d.vault.encrypt(JSON.stringify({ user: name, password }), `${tenantId}:${id}`);
      await this.d.adminPool.query(
        `INSERT INTO data_stores (id, tenant_id, kind, engine, host, port, database_name, tls_mode, secret_enc, key_version, status, last_checked_at)
         VALUES ($1,$2,'hosted','postgres',$3,$4,$5,'require',$6,$7,'connected',now())`, [id, tenantId, t.host, t.port, name, data, keyVersion]);
      await this.d.adminPool.query(`INSERT INTO audit_log (tenant_id, actor_type, action, entity_type, entity_id, after_data) VALUES ($1,'system','datastore.hosted_created','data_store',$2,$3)`,
        [tenantId, id, JSON.stringify({ database: name })]);
      return (await this.row(tenantId))!;
    } finally {
      await lock.query('SELECT pg_advisory_unlock(hashtext($1))', [`hosted:${tenantId}`]).catch(() => {});
      lock.release();
    }
  }

  /**
   * D-Any "Move back to One": a NEW, empty hosted database for one workspace (`ws_<id>_<job>`, its own owner login), the
   * target of a move job. It is not the workspace's store until the job switches (one transaction inserts its row); a
   * failed job drops it again (`dropFresh`). The current hosted database, if any, is never touched.
   */
  async createFresh(tenantId: string, jobId: string): Promise<{ database: string; host: string; port: number; user: string; password: string }> {
    if (!this.enabled) throw new AppError(409, 'hosted_not_available', 'One\'s hosted database is not available on this server.');
    const name = freshName(tenantId, jobId);
    const password = randomBytes(24).toString('base64url');
    await this.owner(async (c) => {
      await HostedStores.ddl(c, 'CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', name, password);
      await HostedStores.ddl(c, 'ALTER ROLE %I CONNECTION LIMIT 10', name);
      await HostedStores.ddl(c, 'ALTER ROLE %I SET idle_in_transaction_session_timeout = %L', name, '60s');
      await HostedStores.ddl(c, 'CREATE DATABASE %I OWNER %I', name, name);
      await HostedStores.ddl(c, 'REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', name);
      await HostedStores.ddl(c, 'GRANT CONNECT, TEMPORARY ON DATABASE %I TO %I', name, name);
    });
    const t = this.target();
    return { database: name, host: t.host, port: t.port, user: name, password };
  }

  /** Drops a fresh hosted database made by `createFresh` for a job that failed (only names of that shape, never the live one). */
  async dropFresh(tenantId: string, jobId: string): Promise<void> {
    const name = freshName(tenantId, jobId);
    if ((await this.row(tenantId))?.database_name === name) return;
    await this.owner(async (c) => {
      await HostedStores.ddl(c, 'DROP DATABASE IF EXISTS %I WITH (FORCE)', name);
      for (const r of [`${name}_rt`, name]) await HostedStores.ddl(c, 'DROP ROLE IF EXISTS %I', r);
    });
  }

  /** After a job switched to its fresh database: the same statement timeout as every hosted login (not set while copying). */
  async settleFresh(tenantId: string, jobId: string): Promise<void> {
    await this.owner((c) => HostedStores.ddl(c, 'ALTER ROLE %I SET statement_timeout = %L', freshName(tenantId, jobId), '15s'));
  }

  /** Driver config for the app containers at runtime (internal network: our host name, no public-address check, no TLS).
   *  The runtime login when the store has one; stores made before P21 fall back to the owner until ensureRuntime ran. */
  clientConfig(tenantId: string, r: HostedRow): ClientConfig {
    const cred = this.cred(tenantId, r);
    return { host: r.host, port: r.port, database: r.database_name, user: cred.rtUser ?? cred.user, password: cred.rtPassword ?? cred.password, ssl: false,
      connectionTimeoutMillis: 5000, statement_timeout: 15000, query_timeout: 15000, application_name: 'unified-crm' };
  }

  /** The owner login, for migrations only (DDL). */
  migratorConfig(tenantId: string, r: HostedRow): ClientConfig {
    const cred = this.cred(tenantId, r);
    return { host: r.host, port: r.port, database: r.database_name, user: cred.user, password: cred.password, ssl: false,
      connectionTimeoutMillis: 5000, statement_timeout: 120000, query_timeout: 120000, application_name: 'unified-crm-migrate' };
  }

  async usage(tenantId: string): Promise<{ database: string; sizeMb: number; limitMb: number } | null> {
    const r = await this.row(tenantId);
    if (!r || !this.enabled) return null;
    const bytes = await this.owner(async (c) => Number((await c.query<{ b: string }>('SELECT pg_database_size($1) AS b', [r.database_name])).rows[0]!.b));
    return { database: r.database_name, sizeMb: Math.round((bytes / 1_048_576) * 10) / 10, limitMb: this.d.config.limitMb };
  }

  /** D-Any "Move everything": the tables in the workspace's hosted database (names only); [] when there is none. */
  async tableNames(tenantId: string): Promise<string[]> {
    const r = await this.row(tenantId);
    if (!r || !this.enabled) return [];
    return this.owner(async (c) => (await c.query<{ t: string }>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'`)).rows.map((x) => x.t), r.database_name);
  }

  /** Everything in the workspace's hosted database as JSON lines: {"table": ..., "row": {...}}. The exit path to another database. */
  async *export(tenantId: string): AsyncGenerator<string> {
    const r = await this.row(tenantId);
    if (!r) throw new AppError(404, 'not_found', 'This workspace has no hosted database');
    const c = new pg.Client(this.clientConfig(tenantId, r));
    await c.connect();
    try {
      const tables = (await c.query<{ t: string }>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY 1`)).rows.map((x) => x.t);
      yield `${JSON.stringify({ export: 'unified-crm-hosted', database: r.database_name, tables, at: new Date().toISOString() })}\n`;
      for (const t of tables) {
        for (let offset = 0; ; offset += 1000) {
          const rows = (await c.query(`SELECT row_to_json(x) AS r FROM (SELECT * FROM ${c.escapeIdentifier(t)} ORDER BY ctid LIMIT 1000 OFFSET ${offset}) x`)).rows;
          for (const row of rows) yield `${JSON.stringify({ table: t, row: row.r })}\n`;
          if (rows.length < 1000) break;
        }
      }
    } finally { await c.end().catch(() => {}); }
  }
}
