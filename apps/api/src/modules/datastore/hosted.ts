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
 */
export interface HostedConfig { enabled: boolean; ownerUrl?: string; host?: string; port?: number; limitMb: number }
export interface HostedRow { id: string; database_name: string; host: string; port: number; secret_enc: Buffer; key_version: number }

const nameFor = (tenantId: string) => {
  const n = `ws_${tenantId.replace(/-/g, '').toLowerCase()}`;
  if (!/^ws_[0-9a-f]{32}$/.test(n)) throw new Error('bad tenant id');
  return n;
};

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

  /** Driver config for the app containers (internal network: our host name, no public-address check, no TLS). */
  clientConfig(tenantId: string, r: HostedRow): ClientConfig {
    const cred = JSON.parse(this.d.vault.decrypt(r.secret_enc, r.key_version, `${tenantId}:${r.id}`)) as { user: string; password: string };
    return { host: r.host, port: r.port, database: r.database_name, user: cred.user, password: cred.password, ssl: false,
      connectionTimeoutMillis: 5000, statement_timeout: 15000, query_timeout: 15000, application_name: 'unified-crm' };
  }

  async usage(tenantId: string): Promise<{ database: string; sizeMb: number; limitMb: number } | null> {
    const r = await this.row(tenantId);
    if (!r || !this.enabled) return null;
    const bytes = await this.owner(async (c) => Number((await c.query<{ b: string }>('SELECT pg_database_size($1) AS b', [r.database_name])).rows[0]!.b));
    return { database: r.database_name, sizeMb: Math.round((bytes / 1_048_576) * 10) / 10, limitMb: this.d.config.limitMb };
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
