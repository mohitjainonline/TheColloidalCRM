import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError } from '../errors.js';
import type { EngineAdapter, Engine } from './types.js';

export interface Migration { version: number; name: string; sql: string }

/** Reads `<dir>/<engine>/NNN_name.sql`, numbered 001, 002, ... without gaps. A missing folder means "no migrations". */
export async function loadMigrations(dir: string, engine: Engine): Promise<Migration[]> {
  const folder = join(dir, engine);
  let files: string[];
  try { files = await readdir(folder); } catch { return []; }
  const list = await Promise.all(files.filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort()
    .map(async (f) => ({ version: Number(f.slice(0, 3)), name: f, sql: await readFile(join(folder, f), 'utf8') })));
  list.forEach((m, i) => { if (m.version !== i + 1) throw new Error(`Migrations in ${folder} must be numbered 001, 002, ... without gaps (found ${m.name})`); });
  return list;
}

const stripComments = (sql: string) => sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
const NAMED = /\b(?:create|alter|drop)\s+(?:unique\s+)?(?:table|index|view|sequence|type)\s+(?:concurrently\s+)?(?:if\s+(?:not\s+)?exists\s+)?(?:only\s+)?["`]?([a-z_][a-z0-9_]*)["`]?/gi;
const INDEX_ON = /\bcreate\s+(?:unique\s+)?index\b[^;]*?\bon\s+(?:only\s+)?["`]?([a-z_][a-z0-9_]*)["`]?/gi;
const REFERENCES = /\breferences\s+["`]?([a-z_][a-z0-9_]*)["`]?/gi;

/**
 * Every object an app creates, alters, indexes or references must carry its prefix. This is what lets several apps share
 * one store safely, and it rejects foreign keys into another app's tables (apps talk through APIs and events only).
 */
export function checkPrefixes(m: Migration, prefix: string): void {
  const sql = stripComments(m.sql);
  const bad = new Set<string>();
  for (const re of [NAMED, INDEX_ON, REFERENCES]) for (const x of sql.matchAll(re)) if (!x[1]!.toLowerCase().startsWith(prefix)) bad.add(x[1]!);
  if (bad.size) throw new Error(`${m.name}: every table/index must start with "${prefix}" and may only reference the app's own tables (found: ${[...bad].join(', ')})`);
}

function bookkeepingSql(engine: Engine, p: string): string {
  if (engine === 'mysql') return `
    CREATE TABLE IF NOT EXISTS ${p}schema_version (version INT PRIMARY KEY, name VARCHAR(255) NOT NULL, applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
    CREATE TABLE IF NOT EXISTS ${p}store_owner (tenant_id VARCHAR(255) PRIMARY KEY) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
    CREATE TABLE IF NOT EXISTS ${p}outbox (id CHAR(36) PRIMARY KEY, tenant_id VARCHAR(255) NOT NULL, event_type VARCHAR(255) NOT NULL, payload JSON,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), published_at DATETIME(3) NULL, KEY ${p}outbox_pending (published_at, id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
    CREATE TABLE IF NOT EXISTS ${p}processed_events (event_id VARCHAR(255) PRIMARY KEY, event_type VARCHAR(255) NOT NULL, processed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
    CREATE TABLE IF NOT EXISTS ${p}idempotency (\`key\` VARCHAR(255) PRIMARY KEY, result JSON, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
    CREATE TABLE IF NOT EXISTS ${p}sagas (id VARCHAR(255) PRIMARY KEY, type VARCHAR(255) NOT NULL, data JSON NOT NULL, status VARCHAR(32) NOT NULL, step INT NOT NULL DEFAULT 0, comp_from INT,
      results JSON NOT NULL, attempts INT NOT NULL DEFAULT 0, next_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), error TEXT,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), KEY ${p}sagas_due (status, next_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
  if (engine === 'mssql') {
    // SQL Server: no CREATE TABLE IF NOT EXISTS; each statement is its own batch (GO). Text keys use the binary collation
    // of the records tables (records/sql.ts mssqlDialect).
    const T = 'NVARCHAR(255) COLLATE Latin1_General_100_BIN2', X = 'NVARCHAR(MAX) COLLATE Latin1_General_100_BIN2';
    const make = (name: string, cols: string, extra = '') => `IF OBJECT_ID(N'${name}', N'U') IS NULL BEGIN CREATE TABLE "${name}" (${cols}); ${extra} END`;
    return [
      make(`${p}schema_version`, `version INT PRIMARY KEY, name ${T} NOT NULL, applied_at DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME()`),
      make(`${p}store_owner`, `tenant_id ${T} PRIMARY KEY`),
      make(`${p}outbox`, `id NVARCHAR(36) COLLATE Latin1_General_100_BIN2 PRIMARY KEY, tenant_id ${T} NOT NULL, event_type ${T} NOT NULL, payload ${X} NULL, created_at DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME(), published_at DATETIME2(3) NULL`,
        `CREATE INDEX "${p}outbox_pending" ON "${p}outbox" (published_at, id);`),
      make(`${p}processed_events`, `event_id ${T} PRIMARY KEY, event_type ${T} NOT NULL, processed_at DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME()`),
      make(`${p}idempotency`, `"key" ${T} PRIMARY KEY, result ${X} NULL, created_at DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME()`),
      make(`${p}sagas`, `id ${T} PRIMARY KEY, type ${T} NOT NULL, data ${X} NOT NULL, status NVARCHAR(32) NOT NULL, step INT NOT NULL DEFAULT 0, comp_from INT NULL, results ${X} NOT NULL DEFAULT N'{}', attempts INT NOT NULL DEFAULT 0, next_at DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME(), error ${X} NULL, created_at DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME(), updated_at DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME()`,
        `CREATE INDEX "${p}sagas_due" ON "${p}sagas" (status, next_at);`)
    ].join('\nGO\n');
  }
  if (engine !== 'postgres') throw new HttpError(501, 'engine_not_available', `${engine} stores are not supported yet.`);
  return `
    CREATE TABLE IF NOT EXISTS ${p}schema_version (version int PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS ${p}store_owner (tenant_id text PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS ${p}outbox (id uuid PRIMARY KEY, tenant_id text NOT NULL, event_type text NOT NULL, payload jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), published_at timestamptz);
    CREATE INDEX IF NOT EXISTS ${p}outbox_pending ON ${p}outbox (id) WHERE published_at IS NULL;
    CREATE TABLE IF NOT EXISTS ${p}processed_events (event_id text PRIMARY KEY, event_type text NOT NULL, processed_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS ${p}idempotency (key text PRIMARY KEY, result jsonb, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS ${p}sagas (id text PRIMARY KEY, type text NOT NULL, data jsonb NOT NULL, status text NOT NULL,
      step int NOT NULL DEFAULT 0, comp_from int, results jsonb NOT NULL DEFAULT '{}', attempts int NOT NULL DEFAULT 0,
      next_at timestamptz NOT NULL DEFAULT now(), error text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS ${p}sagas_due ON ${p}sagas (next_at) WHERE status IN ('running','compensating');`;
}

/**
 * Installs the SDK bookkeeping tables, claims the store for the tenant, then applies pending app migrations, each in its
 * own transaction under a named lock (safe when several app replicas start at once). Idempotent.
 */
export async function migrate(adapter: EngineAdapter, o: { prefix: string; tenantId: string; migrations: Migration[] }): Promise<{ version: number; applied: number[] }> {
  if (!/^[a-z][a-z0-9]{1,5}_$/.test(o.prefix)) throw new Error(`bad table prefix "${o.prefix}"`);
  for (const m of o.migrations) checkPrefixes(m, o.prefix);
  const p = o.prefix, lockName = `crm-migrate:${p}`;

  await adapter.tx(async (db) => {
    await db.lock(lockName);
    await db.execute(bookkeepingSql(adapter.engine, p));
    const owner = (await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM ${p}store_owner`))[0];
    if (!owner) await db.execute(`INSERT INTO ${p}store_owner (tenant_id) VALUES ($1)`, [o.tenantId]);
    else if (owner.tenant_id !== o.tenantId) throw new HttpError(409, 'datastore_belongs_to_other', 'This database already holds this app\'s data for another workspace. Use a different database.');
  });

  const applied: number[] = [];
  for (const m of o.migrations) {
    const did = await adapter.tx(async (db) => {
      await db.lock(lockName);
      if ((await db.query(`SELECT 1 AS x FROM ${p}schema_version WHERE version = $1`, [m.version])).length) return false;
      await db.execute(m.sql);
      await db.execute(`INSERT INTO ${p}schema_version (version, name) VALUES ($1, $2)`, [m.version, m.name]);
      return true;
    });
    if (did) applied.push(m.version);
  }
  return { version: o.migrations.length, applied };
}

export async function schemaVersion(adapter: EngineAdapter, prefix: string): Promise<number> {
  return adapter.tx(async (db) => Number((await db.query<{ v: number | null }>(`SELECT max(version) AS v FROM ${prefix}schema_version`))[0]?.v ?? 0));
}
