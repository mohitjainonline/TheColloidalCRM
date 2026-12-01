import { CoreClient, OutboxPoller, coreResolver, keyFromEnv } from '@crm/app-sdk';
import { buildInventoryApp, buildStores } from './app.js';
import { manifest } from './manifest.js';

/**
 * Container entry point. Env: CORE_URL, CORE_PUBLIC_KEY and APP_PRIVATE_KEY (PEM or base64 of the PEM), PORT (8080),
 * HOST (0.0.0.0 in a container). Each workspace's store comes from core (its own database, or the hosted one).
 */
const env = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };

const core = new CoreClient({ coreUrl: env('CORE_URL'), appSlug: manifest.slug, privateKey: keyFromEnv(env('APP_PRIVATE_KEY')) });
const stores = buildStores(coreResolver(core));
const app = await buildInventoryApp({ corePublicKey: keyFromEnv(env('CORE_PUBLIC_KEY')), stores, core, logger: true });
const poller = new OutboxPoller({ stores, send: (events) => core.publishEvents(events), onError: (tid, e) => app.log.warn({ tid, err: e }, 'outbox drain failed') });

await app.listen({ host: process.env.HOST ?? '0.0.0.0', port: Number(process.env.PORT ?? 8080) });
poller.start();
// health monitor: probes the open stores every 30 s, so a database that is back closes its circuit without waiting for a user
const stopMonitor = stores.startHealthMonitor(30_000, (r) => { if (!r.health.ok) app.log.warn({ store: r.storeId, state: r.health.state, failures: r.health.consecutiveFailures }, 'store unreachable'); });

for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, async () => { poller.stop(); stopMonitor(); await app.close(); await stores.close(); process.exit(0); });
