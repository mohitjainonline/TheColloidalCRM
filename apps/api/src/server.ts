import { createPool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import { buildApp } from './app.js';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL, 10);
if (!config.DATABASE_ADMIN_URL) throw new Error('DATABASE_ADMIN_URL is required');
const adminPool = createPool(config.DATABASE_ADMIN_URL, 4);
if (config.NODE_ENV === 'production' && !(config.SMTP_HOST && config.SMTP_USER && config.SMTP_PASS)) console.warn('Email: not configured (SMTP_HOST/SMTP_USER/SMTP_PASS); codes and invites go to the log only.');
const app = await buildApp({ config, pool, adminPool });

const shutdown = async () => {
  await app.close();
  await pool.end();
  await adminPool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.PORT, host: process.env.HOST ?? '0.0.0.0' });
