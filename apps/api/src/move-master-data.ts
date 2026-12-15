import { createPool } from '@crm/db';
import { SecretVault, loadConfig } from '@crm/shared';
import { DataRouter } from './modules/datastore/router.js';
import { MasterDataMove, type MoveReport } from './modules/datastore/master-move.js';
import { EntitlementGate } from './modules/marketplace/entitlements.js';
import { billingConfig } from './modules/saas-billing/service.js';
import { loadSigningKey, parseEndpoints } from './modules/gateway/gateway.js';

/**
 * N2 step 4: move a workspace's customers and products from core into the Customers and Products apps (or back).
 * Runs inside the api image on the server, with the api's environment (like dist/migrate.js):
 *
 *   node dist/move-master-data.js --tenant <id> --dry-run       what would move; changes nothing
 *   node dist/move-master-data.js --tenant <id>                 move that workspace
 *   node dist/move-master-data.js --all [--dry-run]             every workspace still on core, one by one (stops at the first failure)
 *   node dist/move-master-data.js --tenant <id> --rollback [--force]   back to core
 *   extra: --skip-local-photos (leave photos that are not in Google Drive in core)
 */
const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const val = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const tenant = val('--tenant');
if (!tenant && !has('--all')) { console.error('Give --tenant <id> or --all (and optionally --dry-run, --rollback [--force], --skip-local-photos)'); process.exit(2); }
if (tenant && !/^[0-9a-f-]{36}$/i.test(tenant)) { console.error('--tenant must be a workspace id (uuid)'); process.exit(2); }

const config = loadConfig();
if (!config.DATABASE_ADMIN_URL) throw new Error('DATABASE_ADMIN_URL is required');
const pool = createPool(config.DATABASE_URL, 2);
const adminPool = createPool(config.DATABASE_ADMIN_URL, 2);
const vault = new SecretVault(config.MASTER_KEY);
const data = new DataRouter({ controlPool: pool, adminPool, vault });
const bcfg = billingConfig(config);
const gate = new EntitlementGate(adminPool, { billingOn: !!(config.RAZORPAY_PLATFORM_KEY_ID && config.RAZORPAY_PLATFORM_KEY_SECRET && bcfg.keyId && bcfg.webhookSecret) });
const mover = new MasterDataMove({ adminPool, data, gate, signingKey: loadSigningKey(config.CORE_SIGNING_KEY), endpoints: parseEndpoints(config.APP_ENDPOINTS), timeoutMs: Math.max(config.GATEWAY_TIMEOUT_MS, 60_000) });

const show = (r: MoveReport) => {
  console.log(`${r.dryRun ? 'DRY RUN' : r.switched ? 'MOVED' : 'NOT SWITCHED'} ${r.tenantId} (${r.ms} ms, run ${r.moveId})${r.skippedPhotos ? `, ${r.skippedPhotos} non-Drive photo(s) left in core` : ''}`);
  for (const t of r.tables) console.log(`  ${t.ok ? 'ok ' : 'BAD'} ${t.app}.${t.table}: core ${t.core.rows} rows${r.dryRun ? `, app has ${t.app_.rows} now` : `, app ${t.app_.rows} rows${t.core.checksum === t.app_.checksum ? ', checksum equal' : ', CHECKSUM DIFFERS'}`}`);
};

let code = 0;
try {
  if (has('--rollback')) {
    if (!tenant) throw new Error('--rollback needs --tenant <id>');
    const r = await mover.rollback(tenant, { force: has('--force') });
    console.log(`BACK TO CORE ${tenant}${r.forced ? ' (forced)' : ''}`);
    for (const c of r.changed) console.log(`  left in the app: ${c.app}.${c.table} (${c.rowsAtMove} → ${c.rowsNow} rows)`);
  } else {
    const ids = tenant ? [tenant] : await mover.pending();
    if (!ids.length) console.log('Nothing to move: every workspace is on the apps already.');
    for (const id of ids) show(await mover.move(id, { dryRun: has('--dry-run'), skipLocalPhotos: has('--skip-local-photos') }));
  }
} catch (e) {
  console.error(`FAILED: ${(e as Error).message}`);
  code = 1;
} finally {
  await data.close().catch(() => {});
  await pool.end(); await adminPool.end();
}
process.exit(code);
