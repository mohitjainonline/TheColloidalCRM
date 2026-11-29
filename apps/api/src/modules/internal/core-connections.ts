import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Pool } from '@crm/db';
import { AppError, type SecretVault } from '@crm/shared';
import { appBySlug } from '../marketplace/registry.js';
import type { AppCaller } from './auth.js';

/**
 * A workspace's connected accounts, decrypted for the ONE app allowed to use that kind (the vault and MASTER_KEY stay in core).
 *   GET /internal/core/connections/payment[?id=]     scope core:payment_connections_read   (the Online payments app)
 * Only connected accounts are returned; a disconnected one is gone at once (its secret was destroyed on disconnect).
 */
const SCOPES: Record<string, string> = { payment: 'core:payment_connections_read' };

export async function coreConnectionRoutes(app: FastifyInstance, d: { adminPool: Pool; vault: SecretVault; caller: (req: FastifyRequest) => Promise<AppCaller> }): Promise<void> {
  app.get('/internal/core/connections/:kind', async (req) => {
    const caller = await d.caller(req);
    const { kind } = z.object({ kind: z.string() }).parse(req.params);
    const scope = SCOPES[kind];
    if (!scope) throw new AppError(404, 'not_found', 'No such connection kind');
    if (!(appBySlug(caller.slug)?.permissions ?? []).includes(scope)) throw new AppError(403, 'forbidden_scope', `${caller.slug} may not do this (needs ${scope})`);
    const { id } = z.object({ id: z.string().uuid().optional() }).parse(req.query);
    const rows = (await d.adminPool.query<{ id: string; provider: string; label: string | null; config: Record<string, unknown>; secret_enc: Buffer; key_version: number }>(
      `SELECT id, provider, label, config, secret_enc, key_version FROM connections
        WHERE tenant_id=$1 AND kind=$2 AND status='connected' AND secret_enc IS NOT NULL AND ($3::uuid IS NULL OR id=$3) ORDER BY created_at`,
      [caller.tenantId, kind, id ?? null])).rows;
    return { data: rows.map((r) => ({ id: r.id, provider: r.provider, label: r.label, config: r.config ?? {},
      secrets: JSON.parse(d.vault.decrypt(r.secret_enc, r.key_version, `${caller.tenantId}:${r.id}`)) as Record<string, string> })) };
  });
}
