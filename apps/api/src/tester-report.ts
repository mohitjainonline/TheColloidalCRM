import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { createPool } from '@crm/db';
import { SecretVault, loadConfig } from '@crm/shared';
import { AdminService } from './modules/admin/service.js';

/**
 * N14: the weekly tester hands its report to One Admin (inside the api image, the api's environment):
 *   docker exec -i crm-api node dist/tester-report.js - < report.json
 * Report: { "summary": "...", "suggestions": [{ "kind": "bug|ui|idea", "app": "leads", "title": "...", "detail": "...",
 * "screenshot": "file.png" (already copied to <platform dir>/tester/) }] }. Only new suggestions are added; one the
 * owner rejected (or that is already there) is skipped. The owner approves or rejects on One Admin → Tester.
 */
const body = z.object({
  summary: z.string().max(4000).optional(),
  suggestions: z.array(z.object({
    kind: z.enum(['bug', 'ui', 'idea']), app: z.string().max(40).optional(), title: z.string().min(3).max(300),
    detail: z.string().max(8000).optional(), screenshot: z.string().max(130).optional(), key: z.string().max(200).optional()
  }).strict()).max(200)
}).strict();

const file = process.argv[2];
if (!file) { console.error('usage: node dist/tester-report.js <report.json | ->'); process.exit(2); }
const raw = file === '-' ? await new Promise<string>((res) => { let s = ''; process.stdin.on('data', (c) => (s += c)); process.stdin.on('end', () => res(s)); }) : await readFile(file, 'utf8');
const report = body.parse(JSON.parse(raw));
const config = loadConfig();
if (!config.DATABASE_ADMIN_URL) throw new Error('DATABASE_ADMIN_URL is required');
const adminPool = createPool(config.DATABASE_ADMIN_URL, 1);
const svc = new AdminService({ adminPool, vault: new SecretVault(config.MASTER_KEY), config: { emails: [], ips: [], platformDir: '' } });
const r = await svc.ingestTesterReport(report);
console.log(JSON.stringify(r));
await adminPool.end();
