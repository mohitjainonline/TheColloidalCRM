import { CoreClient, OutboxPoller, coreResolver, keyFromEnv, staticResolver, type StoreResolver } from '@crm/app-sdk';
import { buildHelloApp, buildStores } from './app.js';
import { manifest } from './manifest.js';

/**
 * Container entry point. Env:
 *   CORE_URL, CORE_PUBLIC_KEY and APP_PRIVATE_KEY (PEM or base64 of the PEM), PORT (default 8080), HOST (default 0.0.0.0 for a container; 127.0.0.1 when run on a host)
 *   DEV_DATABASE_URL  optional: every tenant uses this one Postgres (local development only; core decides in production)
 */
const env = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };

const client = new CoreClient({ coreUrl: env('CORE_URL'), appSlug: manifest.slug, privateKey: keyFromEnv(env('APP_PRIVATE_KEY')) });
const dev = process.env.DEV_DATABASE_URL;
const resolver: StoreResolver = dev ? staticResolver(() => ({ id: 'dev', engine: 'postgres', connection: dev })) : coreResolver(client);
const stores = buildStores(resolver);
const app = await buildHelloApp({ corePublicKey: keyFromEnv(env('CORE_PUBLIC_KEY')), stores, logger: true });
const poller = new OutboxPoller({ stores, send: (events) => client.publishEvents(events), onError: (tid, e) => app.log.warn({ tid, err: e }, 'outbox drain failed') });

await app.listen({ host: process.env.HOST ?? '0.0.0.0', port: Number(process.env.PORT ?? 8080) });
poller.start();
// health monitor: probes the open stores every 30 s, so a database that is back closes its circuit without waiting for a user
const stopMonitor = stores.startHealthMonitor(30_000, (r) => { if (!r.health.ok) app.log.warn({ store: r.storeId, state: r.health.state, failures: r.health.consecutiveFailures }, 'store unreachable'); });

for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, async () => { poller.stop(); stopMonitor(); await app.close(); await stores.close(); process.exit(0); });
