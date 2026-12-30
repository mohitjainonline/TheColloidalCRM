import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type Pool } from '@crm/db';
import { AppError, SecretVault, badRequest, notFound } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { audit } from '../common/helpers.js';
import type { ClientConfig } from 'pg';
import { connectionConfig, testPostgres, type StoreInput, type TestHooks, type TestResult } from './postgres.js';
import { testMysql } from './mysql.js';
import { testMssql } from './mssql.js';
import { testMongo } from './mongodb.js';
import { ENGINE_LABEL } from './app-stores.js';
import { provisionStore, type TenantProfile } from './provision.js';
import { latestSchemaVersion, type DataRouter } from './router.js';
import { appBySlug, isOffered } from '../marketplace/registry.js';
import type { HostedStores } from './hosted.js';
import type { GoogleSheets } from './google.js';
import { callAppStore, type AppOpDeps } from '../apps-clients/app-op.js';
import { WorkspaceMoves } from './workspace-move.js';
import { MasterDataMove } from './master-move.js';
import type { DrivePhotos } from '../catalog/drive.js';
import type { ProductsPlace } from '../apps-clients/products.js';
import type { CustomersPlace } from '../apps-clients/customers.js';

const PUBLIC = 'id, engine, host, port, database_name, tls_mode, status, schema_version, server_version, last_checked_at, last_error, created_at';
const SUPPORTED = ['postgres', 'mysql', 'mssql', 'mongodb'] as const;   // D-Any phase 5: SQL Server and MongoDB (apps' data only, as MySQL)
type FormEngine = typeof SUPPORTED[number];
const DEFAULT_PORT: Record<FormEngine, number> = { postgres: 5432, mysql: 3306, mssql: 1433, mongodb: 27017 };
/** The connection test of each engine a person can type in. */
const testStore = (engine: FormEngine, b: StoreInput, hooks?: TestHooks): Promise<TestResult> =>
  engine === 'mysql' ? testMysql(b, hooks) : engine === 'mssql' ? testMssql(b, hooks) : engine === 'mongodb' ? testMongo(b, hooks) : testPostgres(b, hooks);
const SHEETS_MAX_ROWS = 20_000;   // the SDK's Sheets adapter refuses writes above this per tab (records/sheets.ts maxRowsPerTab) // D-Any: the workspace's one store; sheets, mssql, mongo follow (docs/d-any-design.md)

const body = z.object({
  engine: z.string(),
  host: z.string().trim().min(1).max(255),
  port: z.coerce.number().int().min(1).max(65535).optional(),   // default: 5432 (Postgres), 3306 (MySQL), 1433 (SQL Server), 27017 (MongoDB)
  database: z.string().trim().regex(/^[A-Za-z0-9_.$-]{1,63}$/, 'Database name: letters, digits, _ . $ - only'),
  user: z.string().min(1).max(63),
  password: z.string().min(1).max(500),
  tlsMode: z.enum(['verify', 'require']).default('verify')
}).strict();

export async function dataStoreRoutes(app: FastifyInstance, d: { pool: Pool; adminPool?: Pool; vault: SecretVault; router: DataRouter; hooks?: TestHooks; devApps?: readonly string[]; hosted?: HostedStores; google?: GoogleSheets; apps?: AppOpDeps; drive?: DrivePhotos; products?: ProductsPlace; customers?: CustomersPlace; adminBackup?: { connect(state: string, code: string): Promise<void> } }): Promise<void> {
  const guard = requirePerm('integration.manage');
  // a tester that reaches out to arbitrary hosts must not be a free port scanner: few tests per tenant
  const recent = new Map<string, number[]>();
  const limited = (tid: string) => {
    const now = Date.now(); const list = (recent.get(tid) ?? []).filter((t) => now - t < 10 * 60_000);
    if (list.length >= (d.hooks?.rateLimit ?? 10)) { recent.set(tid, list); return true; }
    list.push(now); recent.set(tid, list); return false;
  };
  const profileOf = (tid: string) => withTenant(d.pool, tid, async (c) => (await c.query<TenantProfile>(
    `SELECT id, legal_name, display_name, state, address, timezone, currency, gstin, tax_details, settings FROM tenants WHERE id=$1`, [tid])).rows[0]!);
  const configFor = async (b: StoreInput): Promise<ClientConfig> => {
    const cfg = await connectionConfig(b, d.hooks);
    if (typeof cfg === 'string') throw new AppError(422, 'datastore_invalid_host', 'That host is not allowed.');
    return cfg;
  };
  const parse = (raw: unknown): StoreInput & { engine: FormEngine } => {
    const b = body.parse(raw);
    if (!(SUPPORTED as readonly string[]).includes(b.engine)) throw badRequest(`Engine '${b.engine}' is not available yet. Available: ${SUPPORTED.join(', ')}`);
    const engine = b.engine as FormEngine;
    return { ...b, port: b.port ?? DEFAULT_PORT[engine], engine };
  };
  /** An app's own database: Postgres, or MySQL 8 / SQL Server / MongoDB when the app supports it (R9, D-Any phase 5). */
  const parseForApp = (raw: unknown, a: { name: string; engines?: string[] }): StoreInput & { engine: FormEngine } => {
    const b = parse(raw);
    if (!(a.engines ?? ['postgres']).includes(b.engine)) throw new AppError(422, 'engine_not_supported', `${a.name} cannot keep its data in ${ENGINE_LABEL[b.engine] ?? b.engine}.`);
    return b;
  };

  app.get('/v1/data-store', { preHandler: guard }, async (req) => ({
    supportedEngines: SUPPORTED,
    latestSchemaVersion: await latestSchemaVersion(),
    store: await withTenant(d.pool, req.user.tid, async (c) => (await c.query(`SELECT ${PUBLIC} FROM data_stores WHERE app_slug IS NULL AND kind = 'byodb' AND status <> 'disconnected'`)).rows[0] ?? null),
    // D-Any phase 2: a Google Sheet for the whole workspace (connected through Google, not with a form)
    googleSheetsAvailable: !!d.google?.enabled,
    sheetsMaxRowsPerTab: SHEETS_MAX_ROWS,
    // phase 3: "Move everything" is possible on this server; One's database already holds data for this workspace
    moveAvailable: !!d.apps,
    hostedHasData: !!(await d.hosted?.row(req.user.tid).catch(() => undefined)),
    // follow-up: "Move back to One" (from the workspace's own database into a fresh hosted one) is possible on this server
    moveBackAvailable: !!(d.apps && d.hosted?.enabled),
    // an old workspace: customers / products still in core; "Move everything" moves them into the apps first
    masterDataInCore: !(await d.customers?.inApp(req.user.tid)) || !(await d.products?.inApp(req.user.tid))
  }));

  // a connection test only (nothing is saved): PostgreSQL, MySQL 8, SQL Server or MongoDB
  app.post('/v1/data-store/test', { preHandler: guard }, async (req) => {
    const b = parse(req.body);
    if (limited(req.user.tid)) throw new AppError(429, 'too_many_tests', 'Too many connection tests; try again in a few minutes');
    return testStore(b.engine, b, d.hooks);
  });

  app.post('/v1/data-store', { preHandler: guard }, async (req, reply) => {
    const b = parse(req.body);
    // D-Any: a MySQL / SQL Server / MongoDB workspace store holds the apps' data only, so core's own customers / products
    // must already be in the Customers and Products apps (which then keep them there), and nothing may be in One's hosted
    // database yet (that is what "Move everything" is for: it would otherwise be left behind unseen).
    if (b.engine !== 'postgres') {
      if (!(await d.customers?.inApp(req.user.tid)) || !(await d.products?.inApp(req.user.tid)))
        throw new AppError(409, 'master_data_in_core', `Your customers and products must move to the Customers and Products apps before your workspace can use ${ENGINE_LABEL[b.engine]}. Use "Move everything": it moves them into the apps first, then everything else.`);
      if (await d.hosted?.row(req.user.tid)) throw new AppError(409, 'hosted_has_data', 'Your apps already keep data in One\'s database. Use "Move everything" to copy it into your database and switch in one step.');
    }
    if (limited(req.user.tid)) throw new AppError(429, 'too_many_tests', 'Too many connection tests; try again in a few minutes');
    const t: TestResult = await testStore(b.engine, b, d.hooks);
    if (!t.ok) throw new AppError(422, `datastore_${t.category}`, t.message);
    if (!t.canCreateTables) throw new AppError(422, 'datastore_needs_privileges', b.engine !== 'postgres' ? `This database user needs permission to create ${b.engine === 'mongodb' ? 'collections' : 'tables'}, so your apps can set themselves up.` : 'This database user needs permission to create tables in the public schema.');
    const id = randomUUID();
    // Postgres: core's own tables are installed/updated in THEIR database; MySQL / SQL Server / MongoDB: each app sets up its own tables on first use
    const schemaVersion = b.engine === 'postgres' ? (await provisionStore(await configFor(b), await profileOf(req.user.tid))).schemaVersion : 0;
    const row = await withTenant(d.pool, req.user.tid, async (c) => {
      if ((await c.query(`SELECT 1 FROM data_stores WHERE app_slug IS NULL AND kind = 'byodb' AND status <> 'disconnected'`)).rowCount) throw new AppError(409, 'datastore_exists', 'A database is already connected. Disconnect it first.');
      if ((await c.query(`SELECT 1 FROM workspace_moves WHERE status='running'`)).rowCount) throw new AppError(409, 'move_running', 'Your data is moving right now. Wait for it to finish.');
      const { data, keyVersion } = d.vault.encrypt(JSON.stringify({ user: b.user, password: b.password }), `${req.user.tid}:${id}`);
      const r = (await c.query(
        `INSERT INTO data_stores (id, tenant_id, engine, host, port, database_name, tls_mode, secret_enc, key_version, server_version, schema_version, last_checked_at, created_by)
         VALUES ($1,$2,$12,$3,$4,$5,$6,$7,$8,$9,$10,now(),$11) RETURNING ${PUBLIC}`,
        [id, req.user.tid, b.host, b.port, b.database, b.tlsMode, data, keyVersion, t.serverVersion, schemaVersion, req.user.sub, b.engine])).rows[0];
      await audit(c, req.user.tid, req.user.sub, 'datastore.connect', 'data_store', id, { engine: b.engine, host: b.host, port: b.port, database: b.database }); // never the credentials
      return r;
    });
    d.router.evict(req.user.tid);
    return reply.status(201).send({ ...row, canCreateTables: t.canCreateTables, latencyMs: t.latencyMs });
  });

  // health check with the stored credentials
  app.post('/v1/data-store/check', { preHandler: guard }, async (req) => {
    if (limited(req.user.tid)) throw new AppError(429, 'too_many_tests', 'Too many connection tests; try again in a few minutes');
    const cur = await withTenant(d.pool, req.user.tid, async (c) => (await c.query(
      `SELECT id, engine, host, port, database_name, tls_mode, secret_enc, key_version FROM data_stores WHERE app_slug IS NULL AND kind = 'byodb' AND status <> 'disconnected' AND secret_enc IS NOT NULL`)).rows[0]);
    if (!cur) throw notFound('No database is connected');
    if (cur.engine === 'sheets') {
      if (!d.google?.enabled) throw new AppError(503, 'google_not_configured', 'Google Sheets is not available on this server yet.');
      const ok = await d.google.access(req.user.tid, cur).then(() => true, () => false);
      await withTenant(d.pool, req.user.tid, (c) => c.query(`UPDATE data_stores SET status=$2, last_checked_at=now(), last_error=$3 WHERE id=$1`, [cur.id, ok ? 'connected' : 'error', ok ? null : 'Google access was removed. Connect the Google Sheet again.']));
      return ok ? { ok: true, serverVersion: 'Google Sheets', latencyMs: 0, canCreateTables: true } : { ok: false, category: 'auth_failed', message: 'Google access was removed. Connect the Google Sheet again.' };
    }
    const cred = JSON.parse(d.vault.decrypt(cur.secret_enc, cur.key_version, `${req.user.tid}:${cur.id}`)) as { user: string; password: string };
    const input = { host: cur.host, port: cur.port, database: cur.database_name, tlsMode: cur.tls_mode, ...cred };
    const t = await testStore((SUPPORTED as readonly string[]).includes(cur.engine) ? cur.engine as FormEngine : 'postgres', input, d.hooks);
    await withTenant(d.pool, req.user.tid, (c) => c.query(
      `UPDATE data_stores SET status=$2, last_checked_at=now(), last_error=$3, server_version=COALESCE($4, server_version) WHERE id=$1`,
      [cur.id, t.ok ? 'connected' : 'error', t.ok ? null : t.category, t.ok ? t.serverVersion : null]));
    return t;
  });

  // the business profile (company name, GSTIN, state, currency, timezone, policies) is mirrored into the customer's database; re-copy it after a change
  app.post('/v1/data-store/sync-profile', { preHandler: guard }, async (req) => {
    const cur = await withTenant(d.pool, req.user.tid, async (c) => (await c.query(
      `SELECT id, host, port, database_name, tls_mode, secret_enc, key_version FROM data_stores WHERE app_slug IS NULL AND kind = 'byodb' AND engine = 'postgres' AND status <> 'disconnected' AND secret_enc IS NOT NULL`)).rows[0]);
    if (!cur) throw notFound('No PostgreSQL database is connected');
    const cred = JSON.parse(d.vault.decrypt(cur.secret_enc, cur.key_version, `${req.user.tid}:${cur.id}`)) as { user: string; password: string };
    await provisionStore(await configFor({ host: cur.host, port: cur.port, database: cur.database_name, tlsMode: cur.tls_mode, ...cred }), await profileOf(req.user.tid));
    return { synced: true };
  });

  // apply data-plane migrations shipped with a newer release to the customer's database
  app.post('/v1/data-store/upgrade', { preHandler: guard }, async (req) => {
    if (limited(req.user.tid)) throw new AppError(429, 'too_many_tests', 'Too many requests; try again in a few minutes');
    const cur = await withTenant(d.pool, req.user.tid, async (c) => (await c.query(
      `SELECT id, host, port, database_name, tls_mode, secret_enc, key_version FROM data_stores WHERE app_slug IS NULL AND kind = 'byodb' AND engine = 'postgres' AND status <> 'disconnected' AND secret_enc IS NOT NULL`)).rows[0]);
    if (!cur) throw notFound('No PostgreSQL database is connected');
    const cred = JSON.parse(d.vault.decrypt(cur.secret_enc, cur.key_version, `${req.user.tid}:${cur.id}`)) as { user: string; password: string };
    const { schemaVersion } = await provisionStore(await configFor({ host: cur.host, port: cur.port, database: cur.database_name, tlsMode: cur.tls_mode, ...cred }), await profileOf(req.user.tid));
    await withTenant(d.pool, req.user.tid, async (c) => {
      await c.query('UPDATE data_stores SET schema_version=$2, status=\'connected\', last_error=NULL, last_checked_at=now() WHERE id=$1', [cur.id, schemaVersion]);
      await audit(c, req.user.tid, req.user.sub, 'datastore.upgrade', 'data_store', cur.id, { schemaVersion });
    });
    d.router.evict(req.user.tid);
    return { schemaVersion, latest: await latestSchemaVersion() };
  });

  // D-Any: disconnecting never falls back to an empty store silently. Without `?confirm=start_empty` the answer is 409
  // saying what would happen; the data stays in the subscriber's database either way (we never delete it).
  app.delete('/v1/data-store', { preHandler: guard }, async (req, reply) => {
    const { confirm } = z.object({ confirm: z.string().optional() }).parse(req.query);
    const old = await withTenant(d.pool, req.user.tid, async (c) => {
      if ((await c.query(`SELECT 1 FROM workspace_moves WHERE status='running'`)).rowCount) throw new AppError(409, 'move_running', 'Your data is moving right now. Wait for it to finish.');
      const cur = (await c.query<{ id: string; engine: string; secret_enc: Buffer | null; key_version: number | null }>(
        `SELECT id, engine, secret_enc, key_version FROM data_stores WHERE app_slug IS NULL AND kind = 'byodb' AND status <> 'disconnected'`)).rows[0];
      if (!cur) throw notFound('No database is connected');
      if (confirm !== 'start_empty') throw new AppError(409, 'disconnect_needs_confirmation',
        'If you disconnect, your apps stop using this database and go back to One\'s database, which does NOT have the data kept here (they will look empty, or show the old copy from before your move). Your data stays in your database. To keep using it in One, choose "Move back to One" first. To go ahead anyway, confirm that your apps will start empty.');
      await c.query(`UPDATE data_stores SET secret_enc=NULL, status='disconnected', disconnected_at=now() WHERE id=$1`, [cur.id]);
      await audit(c, req.user.tid, req.user.sub, 'datastore.disconnect', 'data_store', cur.id, { engine: cur.engine, confirmed: 'start_empty' });
      return cur;
    });
    if (old.engine === 'sheets' && d.google) await d.google.revoke(req.user.tid, old).catch(() => {});
    d.router.evict(req.user.tid);
    return reply.status(204).send();
  });

  // ------------------------------------------------------------ D-Any phase 3: "Move everything"
  // follow-up (2026-12-30): an old workspace (customers / products still in core) moves them into the apps as the job's
  // first step (N2 step 4, verified, undone on failure)
  const master = d.apps && d.adminPool ? new MasterDataMove({ ...d.apps, adminPool: d.adminPool, data: d.router, gate: d.apps.gate }) : undefined;
  const moves = d.apps ? new WorkspaceMoves({ pool: d.pool, vault: d.vault, apps: d.apps, router: d.router, hosted: d.hosted, google: d.google, pollMs: d.hooks?.movePollMs,
    master, masterOpts: d.hooks?.masterSettleMs !== undefined ? { settleMs: d.hooks.masterSettleMs, afterSwitchPauseMs: d.hooks.masterSettleMs } : undefined, outboxWaitMs: d.hooks?.outboxWaitMs }) : undefined;
  /** Customers / products still in core: checked now (apps there, not read-only, no photos only on our server), moved by the job. */
  const masterFirst = async (tid: string): Promise<boolean> => {
    // read fresh (the places' "where is it" caches may be up to 10 s old right after a move)
    const fresh = d.adminPool ? (await d.adminPool.query<{ p: string | null; c: string | null }>(`SELECT settings->>'productsIn' AS p, settings->>'customersIn' AS c FROM tenants WHERE id=$1`, [tid])).rows[0] : undefined;
    if (fresh ? fresh.p === 'app' && fresh.c === 'app' : (await d.customers?.inApp(tid)) && (await d.products?.inApp(tid))) return false;
    if (!master) throw new AppError(409, 'master_data_in_core', 'Your customers and products must move to the Customers and Products apps first.');
    await master.move(tid, { dryRun: true });   // app_missing / app_read_only / partly_moved / local_photos: refused before anything starts
    return true;
  };
  app.post('/v1/data-store/move', { preHandler: guard }, async (req, reply) => {
    if (!moves) throw new AppError(503, 'gateway_not_configured', 'Apps are not available on this server yet.');
    const b = parse(req.body);
    const cur = await moves.current(req.user.tid);
    if (cur && cur.engine === b.engine && cur.host.toLowerCase() === b.host.toLowerCase() && cur.port === b.port && cur.database_name === b.database)
      throw new AppError(422, 'move_same_store', 'Your workspace already keeps its data in that database.');
    if (limited(req.user.tid)) throw new AppError(429, 'too_many_tests', 'Too many connection tests; try again in a few minutes');
    const t: TestResult = await testStore(b.engine, b, d.hooks);
    if (!t.ok) throw new AppError(422, `datastore_${t.category}`, t.message);
    if (!t.canCreateTables) throw new AppError(422, 'datastore_needs_privileges', 'This database user needs permission to create tables, so your apps can set themselves up.');
    const first = await masterFirst(req.user.tid);
    // into a PostgreSQL: core's own tables are installed there first (core's SQL is routed there once the job switches;
    // they start empty: customers and products live in the apps). A database of another workspace is refused here.
    if (b.engine === 'postgres') await provisionStore(await configFor(b), await profileOf(req.user.tid));
    return reply.status(202).send(await moves.start(req.user.tid, req.user.sub, { ...b, engine: b.engine }, t.serverVersion, { masterFirst: first }));
  });
  // follow-up: back to One's hosted database, from the workspace's own database (PostgreSQL, MySQL, SQL Server, MongoDB,
  // Google Sheet). Same rules: every app copies and verifies into a fresh hosted database, then one transaction switches;
  // the subscriber's database is kept as it was.
  app.post('/v1/data-store/move-to-hosted', { preHandler: guard }, async (req, reply) => {
    if (!moves) throw new AppError(503, 'gateway_not_configured', 'Apps are not available on this server yet.');
    if (!d.hosted?.enabled) throw new AppError(409, 'hosted_not_available', 'One\'s hosted database is not available on this server.');
    if (!(await moves.current(req.user.tid))) throw new AppError(422, 'move_same_store', 'Your workspace already keeps its data in One\'s database.');
    const first = await masterFirst(req.user.tid);
    return reply.status(202).send(await moves.start(req.user.tid, req.user.sub, { kind: 'hosted' }, undefined, { masterFirst: first }));
  });
  app.get('/v1/data-store/move', { preHandler: guard }, async (req) => ({ move: moves ? await moves.status(req.user.tid) : null }));

  // ------------------------------------------------------------ D-Any phase 2: a Google Sheet for the whole workspace
  // Same consent as an app's sheet (their own Google account, drive.file), keyed on the workspace (no app). Data cannot
  // be moved INTO a sheet, so it is offered only while nothing is kept in One's database yet (a new workspace).
  app.post('/v1/data-store/google', { preHandler: guard }, async (req) => {
    const tid = req.user.tid;
    if (!d.google?.enabled) throw new AppError(503, 'google_not_configured', 'Google Sheets is not available on this server yet.');
    if (!(await d.customers?.inApp(tid)) || !(await d.products?.inApp(tid)))
      throw new AppError(409, 'master_data_in_core', 'Your customers and products must move to the Customers and Products apps before your workspace can use a Google Sheet.');
    if (await d.hosted?.row(tid)) throw new AppError(409, 'hosted_has_data', 'Your apps already keep data in One\'s database, and data cannot be moved into a Google Sheet. Choose MySQL and "Move everything", or keep One\'s database.');
    const has = await withTenant(d.pool, tid, (c) => c.query(`SELECT 1 FROM data_stores WHERE app_slug IS NULL AND kind = 'byodb' AND status <> 'disconnected'`));
    if (has.rowCount) throw new AppError(409, 'datastore_exists', 'A database is already connected. Disconnect it first.');
    return d.google.start(tid, req.user.sub, null, 'sheet');
  });

  // ------------------------------------------------------------------ per-app stores (P7)
  // An app that runs in its own container may keep this workspace's data in a separate database. The app installs and
  // upgrades its own (prefixed) tables there through the SDK; nothing is provisioned here. Apps still inside core share
  // the workspace database (their tables reference each other).
  const appParam = z.object({ slug: z.string().min(1).max(40) });
  const containerApp = (slug: string) => {
    const a = appBySlug(slug);
    if (!a || !isOffered(slug, d.devApps ?? [])) throw notFound('App not found');
    if (a.runtime !== 'container') throw new AppError(409, 'app_uses_workspace_store', `${a.name} uses your workspace database until it moves to its own container.`);
    return a;
  };

  app.get('/v1/data-stores', { preHandler: guard }, async (req) => {
    const rows = await withTenant(d.pool, req.user.tid, async (c) => (await c.query(`SELECT app_slug, kind, ${PUBLIC} FROM data_stores WHERE status <> 'disconnected' ORDER BY app_slug NULLS FIRST`)).rows);
    return {
        workspace: rows.find((r) => r.app_slug === null && r.kind === 'byodb') ?? null,
      apps: rows.filter((r) => r.app_slug !== null),
      hosted: d.hosted ? await d.hosted.usage(req.user.tid).catch(() => null) : null,   // our database for container apps, when there is one
      hostedAvailable: !!d.hosted?.enabled,
      googleSheetsAvailable: !!d.google?.enabled
    };
  });

  /** N2: Products / Customers keep their data in core for a workspace whose data is not in the app yet (moved in step 4) */
  const ownStore = async (tid: string, slug: string) => {
    if (slug === 'products' && !(await d.products?.inApp(tid))) throw new AppError(409, 'app_uses_workspace_store', 'Products uses your workspace database until your products move to the Products app.');
    if (slug === 'customers' && !(await d.customers?.inApp(tid))) throw new AppError(409, 'app_uses_workspace_store', 'Customers uses your workspace database until your customers move to the Customers app.');
  };
  app.post('/v1/data-stores/apps/:slug', { preHandler: guard }, async (req, reply) => {
    const { slug } = appParam.parse(req.params);
    const a = containerApp(slug);
    await ownStore(req.user.tid, slug);
    const b = parseForApp(req.body, a);
    if (limited(req.user.tid)) throw new AppError(429, 'too_many_tests', 'Too many connection tests; try again in a few minutes');
    const t: TestResult = await testStore(b.engine, b, d.hooks);
    if (!t.ok) throw new AppError(422, `datastore_${t.category}`, t.message);
    if (!t.canCreateTables) throw new AppError(422, 'datastore_needs_privileges', `This database user needs permission to create tables, so ${a.name} can set itself up.`);
    const id = randomUUID();
    const row = await withTenant(d.pool, req.user.tid, async (c) => {
      if ((await c.query(`SELECT 1 FROM data_stores WHERE app_slug=$1 AND status <> 'disconnected'`, [slug])).rowCount) throw new AppError(409, 'datastore_exists', `${a.name} already has its own database. Disconnect it first.`);
      const { data, keyVersion } = d.vault.encrypt(JSON.stringify({ user: b.user, password: b.password }), `${req.user.tid}:${id}`);
      const r = (await c.query(
        `INSERT INTO data_stores (id, tenant_id, app_slug, engine, host, port, database_name, tls_mode, secret_enc, key_version, server_version, last_checked_at, created_by)
         VALUES ($1,$2,$3,$12,$4,$5,$6,$7,$8,$9,$10,now(),$11) RETURNING app_slug, ${PUBLIC}`,
        [id, req.user.tid, slug, b.host, b.port, b.database, b.tlsMode, data, keyVersion, t.serverVersion, req.user.sub, b.engine])).rows[0];
      await audit(c, req.user.tid, req.user.sub, 'datastore.connect', 'data_store', id, { app: slug, engine: b.engine, host: b.host, port: b.port, database: b.database });
      return r;
    });
    return reply.status(201).send({ ...row, latencyMs: t.latencyMs });
  });

  // ------------------------------------------------------------ moving an app's data to another database (R9)
  // 1. the person gives the new (empty) database; we test it like a new connection, keep its credentials with the move,
  //    and ask the app to copy. The app holds this workspace's requests while it copies and verifies (a few seconds to
  //    minutes); everything else keeps working.
  const MOVE_PUBLIC = 'id, app_slug, engine, host, port, database_name, from_store, status, report, error, created_at, finished_at, workspace_move_id';
  app.post('/v1/data-stores/apps/:slug/move', { preHandler: guard }, async (req, reply) => {
    const { slug } = appParam.parse(req.params);
    const a = containerApp(slug);
    await ownStore(req.user.tid, slug);
    if (!d.apps) throw new AppError(503, 'gateway_not_configured', 'Apps are not available on this server yet.');
    const b = parseForApp(req.body, a);
    if (limited(req.user.tid)) throw new AppError(429, 'too_many_tests', 'Too many connection tests; try again in a few minutes');
    const t: TestResult = await testStore(b.engine, b, d.hooks);
    if (!t.ok) throw new AppError(422, `datastore_${t.category}`, t.message);
    if (!t.canCreateTables) throw new AppError(422, 'datastore_needs_privileges', `This database user needs permission to create tables, so ${a.name} can set itself up.`);
    const id = randomUUID();
    const row = await withTenant(d.pool, req.user.tid, async (c) => {
      if ((await c.query(`SELECT 1 FROM workspace_moves WHERE status='running'`)).rowCount) throw new AppError(409, 'move_running', 'All your data is moving right now. Wait for it to finish.');
      if ((await c.query(`SELECT 1 FROM data_store_moves WHERE app_slug=$1 AND status='running'`, [slug])).rowCount) throw new AppError(409, 'move_running', `${a.name} is already moving its data. Wait for it to finish.`);
      const cur = (await c.query<{ app_slug: string | null; kind: string; engine: string; host: string; port: number; database_name: string }>(
        `SELECT app_slug, kind, engine, host, port, database_name FROM data_stores WHERE (app_slug=$1 OR app_slug IS NULL) AND status <> 'disconnected'
          ORDER BY app_slug NULLS LAST, (kind = 'hosted') LIMIT 1`, [slug])).rows[0];
      const from = !cur || cur.kind === 'hosted' ? 'hosted' : cur.app_slug ? cur.engine : 'workspace';
      if (cur && cur.kind !== 'hosted' && cur.engine === b.engine && cur.host.toLowerCase() === b.host.toLowerCase() && cur.port === b.port && cur.database_name === b.database)
        throw new AppError(422, 'move_same_store', `${a.name} already keeps its data in that database.`);
      const { data, keyVersion } = d.vault.encrypt(JSON.stringify({ user: b.user, password: b.password }), `${req.user.tid}:${id}`);
      const r = (await c.query(
        `INSERT INTO data_store_moves (id, tenant_id, app_slug, engine, host, port, database_name, tls_mode, secret_enc, key_version, server_version, from_store, status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'running',$13) RETURNING ${MOVE_PUBLIC}`,
        [id, req.user.tid, slug, b.engine, b.host, b.port, b.database, b.tlsMode, data, keyVersion, t.serverVersion, from, req.user.sub])).rows[0];
      await audit(c, req.user.tid, req.user.sub, 'datastore.move_start', 'data_store', id, { app: slug, from, engine: b.engine, host: b.host, port: b.port, database: b.database });
      return r;
    });
    try {
      await callAppStore(d.apps, slug, 'POST', 'move', req.user.tid, { moveId: id });
    } catch (e) {
      await finishMove(req.user.tid, slug, id, 'failed', undefined, 'The app could not start the move. Nothing was changed.');
      throw e;
    }
    return reply.status(202).send(row);
  });

  const finishMove = (tid: string, slug: string, id: string, status: 'done' | 'failed', report?: unknown, error?: string) =>
    withTenant(d.pool, tid, (c) => c.query(`UPDATE data_store_moves SET status=$2, report=$3, error=$4, secret_enc=NULL, finished_at=now() WHERE id=$1 AND status='running'`,
      [id, status, report === undefined ? null : JSON.stringify(report), error ?? null]));

  // 2. the page asks how it goes; when the app has copied and verified everything, the new database becomes the app's
  //    store (one transaction) and the app is told to let requests through. The old store keeps its data.
  app.get('/v1/data-stores/apps/:slug/move', { preHandler: guard }, async (req) => {
    const { slug } = appParam.parse(req.params);
    const a = containerApp(slug);
    const tid = req.user.tid;
    const last = async () => withTenant(d.pool, tid, async (c) => (await c.query(`SELECT ${MOVE_PUBLIC} FROM data_store_moves WHERE app_slug=$1 ORDER BY created_at DESC LIMIT 1`, [slug])).rows[0] ?? null);
    const m = await last();
    if (!m || m.status !== 'running' || !d.apps || m.workspace_move_id) return { move: m };   // part of "Move everything": that job switches
    let st: { state: string; report?: unknown; error?: { code: string; message: string } };
    try { st = await callAppStore(d.apps, slug, 'GET', `move/${m.id}`, tid); }
    catch { return { move: m }; }                                           // the app did not answer this time; ask again
    if (st.state === 'running') return { move: m };
    if (st.state === 'done') {
      const old = await withTenant(d.pool, tid, async (c) => {
        const mv = (await c.query<{ engine: string; host: string; port: number; database_name: string; tls_mode: string; secret_enc: Buffer; key_version: number; server_version: string; created_by: string | null }>(
          `SELECT engine, host, port, database_name, tls_mode, secret_enc, key_version, server_version, created_by FROM data_store_moves WHERE id=$1 AND status='running' FOR UPDATE`, [m.id])).rows[0];
        if (!mv) return undefined;
        const before = (await c.query<{ id: string; engine: string; secret_enc: Buffer | null; key_version: number | null }>(
          `SELECT id, engine, secret_enc, key_version FROM data_stores WHERE app_slug=$1 AND status <> 'disconnected'`, [slug])).rows[0];
        if (before) await c.query(`UPDATE data_stores SET secret_enc=NULL, status='disconnected', disconnected_at=now() WHERE id=$1`, [before.id]);
        // the store keeps the move's id: the credentials were sealed for that id
        await c.query(
          `INSERT INTO data_stores (id, tenant_id, app_slug, engine, host, port, database_name, tls_mode, secret_enc, key_version, server_version, last_checked_at, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now(),$12)`,
          [m.id, tid, slug, mv.engine, mv.host, mv.port, mv.database_name, mv.tls_mode, mv.secret_enc, mv.key_version, mv.server_version, mv.created_by]);
        await c.query(`UPDATE data_store_moves SET status='done', report=$2, secret_enc=NULL, finished_at=now() WHERE id=$1`, [m.id, JSON.stringify(st.report ?? null)]);
        await audit(c, tid, req.user.sub, 'datastore.move_done', 'data_store', m.id, { app: slug, rows: (st.report as { rows?: number } | undefined)?.rows ?? null });
        return { before };
      });
      if (old?.before?.engine === 'sheets' && d.google) await d.google.revoke(tid, old.before).catch(() => {});
    } else {
      const msg = st.state === 'failed' ? st.error?.message ?? 'The copy failed; nothing was switched.' : `${a.name} restarted during the move; nothing was switched. Empty the new database and try again.`;
      await finishMove(tid, slug, m.id, 'failed', undefined, msg);
      await withTenant(d.pool, tid, (c) => audit(c, tid, req.user.sub, 'datastore.move_failed', 'data_store', m.id, { app: slug, code: st.error?.code ?? st.state }));
    }
    await callAppStore(d.apps, slug, 'POST', 'switched', tid).catch(() => {});
    return { move: await last() };
  });

  // ------------------------------------------------------------ Google Sheets as an app's store (P22)
  // 1. the person asks; we answer with Google's consent address (their own Google account, scope drive.file)
  app.post('/v1/data-stores/apps/:slug/google', { preHandler: guard }, async (req) => {
    const { slug } = appParam.parse(req.params);
    const a = containerApp(slug);
    await ownStore(req.user.tid, slug);
    if (!d.google?.enabled) throw new AppError(503, 'google_not_configured', 'Google Sheets is not available on this server yet.');
    if (!(a.engines ?? ['postgres']).includes('sheets')) throw new AppError(422, 'engine_not_supported', `${a.name} cannot keep its data in a Google Sheet. Use a database for it.`);
    const has = await withTenant(d.pool, req.user.tid, (c) => c.query(`SELECT 1 FROM data_stores WHERE app_slug=$1 AND status <> 'disconnected'`, [slug]));
    if (has.rowCount) throw new AppError(409, 'datastore_exists', `${a.name} already has its own database. Disconnect it first.`);
    return d.google.start(req.user.tid, req.user.sub, slug);
  });

  // 2. Google sends the browser back here (no login token on this request: the single-use state says who started it)
  app.get('/v1/data-stores/google/callback', async (req, reply) => {
    const q = z.object({ state: z.string().uuid().optional(), code: z.string().max(2000).optional(), error: z.string().max(200).optional() }).parse(req.query);
    const back = (status: 'connected' | 'error', extra: Record<string, string> = {}) => {
      const origin = d.google?.enabled ? new URL(d.google.redirectOrigin).origin : '';
      return reply.redirect(`${origin}/app/apps?${new URLSearchParams({ sheet: status, ...extra })}`, 302);
    };
    if (!d.google?.enabled) return back('error', { reason: 'google_not_configured' });
    // the product-photo folder (same Google sign-in, same address): back to Products
    const pre0 = q.state ? await d.google.peek(q.state).catch(() => undefined) : undefined;
    // N13: the platform owner's backup folder (One Admin → Backups)
    if (pre0?.purpose === 'admin_backup') {
      const origin = new URL(d.google.redirectOrigin).origin;
      const toAdmin = (status: string, extra: Record<string, string> = {}) => reply.redirect(`${origin}/admin/backups?${new URLSearchParams({ drive: status, ...extra })}`, 302);
      if (!d.adminBackup) return toAdmin('error', { reason: 'not_available' });
      if (q.error || !q.code) return toAdmin('error', { reason: q.error === 'access_denied' ? 'access_denied' : 'google_error' });
      try { await d.adminBackup.connect(q.state!, q.code); return toAdmin('connected'); }
      catch (e) { req.log.warn({ code: (e as AppError).code }, 'admin backup drive connect failed'); return toAdmin('error', { reason: e instanceof AppError ? e.code : 'google_error' }); }
    }
    if (pre0?.purpose === 'drive_photos') {
      const origin = new URL(d.google.redirectOrigin).origin;
      const toProducts = (status: string, extra: Record<string, string> = {}) => reply.redirect(`${origin}/app/products?${new URLSearchParams({ drive: status, ...extra })}`, 302);
      if (!d.drive) return toProducts('error', { reason: 'google_not_configured' });
      if (q.error || !q.code) return toProducts('error', { reason: q.error === 'access_denied' ? 'access_denied' : 'google_error' });
      try {
        const ws = (await d.pool.query<{ name: string }>('SELECT COALESCE(display_name, legal_name) AS name FROM tenants WHERE id=$1', [pre0.tenantId]).catch(() => ({ rows: [] as { name: string }[] }))).rows[0]?.name;
        const folderName = `One – Product photos${ws ? ` – ${ws}` : ''}`;
        const r = await d.google.finishDrive(q.state!, q.code, folderName);
        await d.drive.save(r.tenantId, r.userId, { folderId: r.folderId, folderUrl: r.folderUrl, folderName, refreshToken: r.refreshToken });
        return toProducts('connected');
      } catch (e) {
        req.log.warn({ code: (e as AppError).code, detail: (e as AppError).message }, 'google drive connect failed');
        return toProducts('error', { reason: e instanceof AppError ? e.code : 'google_error' });
      }
    }
    if (q.error || !q.state || !q.code) return back('error', { reason: q.error === 'access_denied' ? 'access_denied' : 'google_error' });
    try {
      const pre = await d.google.peek(q.state);
      if (pre && pre.purpose === 'sheet' && !pre.appSlug) {   // D-Any phase 2: the workspace's one Google Sheet
        const origin = new URL(d.google.redirectOrigin).origin;
        const wsName = (await d.pool.query<{ name: string }>('SELECT COALESCE(display_name, legal_name) AS name FROM tenants WHERE id=$1', [pre.tenantId]).catch(() => ({ rows: [] as { name: string }[] }))).rows[0]?.name;
        try {
          const r = await d.google.finish(q.state, q.code, `One – all apps${wsName ? ` – ${wsName}` : ''}`);
          const id = randomUUID();
          const { data, keyVersion } = d.google.seal(r.tenantId, id, r.refreshToken);
          await withTenant(d.pool, r.tenantId, async (c) => {
            if ((await c.query(`SELECT 1 FROM data_stores WHERE app_slug IS NULL AND kind = 'byodb' AND status <> 'disconnected'`)).rowCount) throw new AppError(409, 'datastore_exists', 'A database is already connected.');
            await c.query(
              `INSERT INTO data_stores (id, tenant_id, engine, host, database_name, secret_enc, key_version, server_version, schema_version, last_checked_at, created_by)
               VALUES ($1,$2,'sheets','sheets.googleapis.com',$3,$4,$5,'Google Sheets',0,now(),$6)`,
              [id, r.tenantId, r.spreadsheetId, data, keyVersion, r.userId]);
            await audit(c, r.tenantId, r.userId, 'datastore.connect', 'data_store', id, { engine: 'sheets', scope: 'workspace', spreadsheetId: r.spreadsheetId });
          });
          d.router.evict(r.tenantId);
        return reply.redirect(`${origin}/app/settings?${new URLSearchParams({ sheet: 'connected', scope: 'workspace' })}#data`, 302);
        } catch (e) {
          req.log.warn({ code: (e as AppError).code }, 'workspace google sheet connect failed');
          return reply.redirect(`${origin}/app/settings?${new URLSearchParams({ sheet: 'error', scope: 'workspace', reason: e instanceof AppError ? e.code : 'google_error' })}#data`, 302);
        }
      }
      const ws = pre ? (await d.pool.query<{ name: string }>('SELECT COALESCE(display_name, legal_name) AS name FROM tenants WHERE id=$1', [pre.tenantId]).catch(() => ({ rows: [] as { name: string }[] }))).rows[0]?.name : undefined;
      const appName = pre ? appBySlug(pre.appSlug)?.name ?? pre.appSlug : 'One';
      const r = await d.google.finish(q.state, q.code, `One – ${appName}${ws ? ` – ${ws}` : ''}`);
      const id = randomUUID();
      const { data, keyVersion } = d.google.seal(r.tenantId, id, r.refreshToken);
      await withTenant(d.pool, r.tenantId, async (c) => {
        if ((await c.query(`SELECT 1 FROM data_stores WHERE app_slug=$1 AND status <> 'disconnected'`, [r.appSlug])).rowCount) throw new AppError(409, 'datastore_exists', 'This app already has its own database.');
        await c.query(
          `INSERT INTO data_stores (id, tenant_id, app_slug, engine, host, database_name, secret_enc, key_version, server_version, last_checked_at, created_by)
           VALUES ($1,$2,$3,'sheets','sheets.googleapis.com',$4,$5,$6,'Google Sheets',now(),$7)`,
          [id, r.tenantId, r.appSlug, r.spreadsheetId, data, keyVersion, r.userId]);
        await audit(c, r.tenantId, r.userId, 'datastore.connect', 'data_store', id, { app: r.appSlug, engine: 'sheets', spreadsheetId: r.spreadsheetId });
      });
      return back('connected', { app: r.appSlug });
    } catch (e) {
      req.log.warn({ code: (e as AppError).code, detail: (e as AppError).message }, 'google sheet connect failed');
      return back('error', { reason: e instanceof AppError ? e.code : 'google_error' });
    }
  });

  // the app goes back to the workspace database; data already in the separate database stays there (moving it: P30).
  // A Google Sheet: Google forgets our access (revoked), the spreadsheet stays in the person's Drive.
  app.delete('/v1/data-stores/apps/:slug', { preHandler: guard }, async (req, reply) => {
    const { slug } = appParam.parse(req.params);
    const old = await withTenant(d.pool, req.user.tid, async (c) => {
      const before = (await c.query<{ id: string; engine: string; secret_enc: Buffer | null; key_version: number | null }>(
        `SELECT id, engine, secret_enc, key_version FROM data_stores WHERE app_slug=$1 AND status <> 'disconnected'`, [slug])).rows[0];
      if (!before) return undefined;
      await c.query(`UPDATE data_stores SET secret_enc=NULL, status='disconnected', disconnected_at=now() WHERE id=$1`, [before.id]);
      await audit(c, req.user.tid, req.user.sub, 'datastore.disconnect', 'data_store', before.id, { app: slug });
      return before;
    });
    if (!old) throw notFound('This app has no database of its own');
    if (old.engine === 'sheets' && d.google) await d.google.revoke(req.user.tid, old).catch(() => {});
    return reply.status(204).send();
  });

  // the exit path from the hosted database: everything as JSON lines (gzip)
  app.get('/v1/data-stores/hosted/export', { preHandler: guard }, async (req, reply) => {
    if (!d.hosted?.enabled) throw notFound('No hosted database on this server');
    const tid = req.user.tid;
    if (!(await d.hosted.row(tid))) throw notFound('This workspace has no hosted database');
    await withTenant(d.pool, tid, (c) => audit(c, tid, req.user.sub, 'datastore.hosted_export', 'data_store', null));
    const { Readable } = await import('node:stream');
    const { createGzip } = await import('node:zlib');
    return reply.type('application/gzip').header('content-disposition', `attachment; filename="workspace-data-${new Date().toISOString().slice(0, 10)}.jsonl.gz"`)
      .send(Readable.from(d.hosted.export(tid)).pipe(createGzip()));
  });
}
