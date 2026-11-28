import { fileURLToPath } from 'node:url';
import { migrate } from '@crm/db';

// Runs with the OWNER role. In Docker the migrations folder is copied to /app/db/migrations.
const url = process.env.DATABASE_OWNER_URL;
if (!url) throw new Error('DATABASE_OWNER_URL is required');
const dir = process.env.MIGRATIONS_DIR ?? fileURLToPath(new URL('../../../db/migrations', import.meta.url));

const n = await migrate(url, dir);
console.log(`migrations applied: ${n}`);
