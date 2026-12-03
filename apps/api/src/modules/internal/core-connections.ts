import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Pool } from '@crm/db';
import { AppError, type SecretVault } from '@crm/shared';
import { appBySlug } from '../marketplace/registry.js';
import type { AppCaller } from './auth.js';

/**
 * A workspace's connected accounts, decrypted for the ONE app allowed to use that kind (the vault and MASTER_KEY stay in core).
 *   GET /internal/core/connections/payment[?id=]     scope core:payment_connections_read   (the Online payments app)
 *   GET /internal/core/connections/ai[?id=&all=1]    scope core:ai_connections  (the AI app; all=1 also returns accounts in
 *                                                    'error' so a fixed key can be tested again)
 *   POST /internal/core/connections/ai/:id/health    scope core:ai_connections  {status: connected|error, error}: the AI app
 *                                                    reports a key the provider rejected, so it stops being used
 *   GET /internal/core/connections/whatsapp[?id=]    scope core:whatsapp_connections_read  (the WhatsApp app; config adds
 *                                                    the number: waAccountId, phoneNumberId, wabaId, displayPhone)
 * Only connected accounts are returned; a disconnected one is gone at once (its secret was destroyed on disconnect).
 */
const SCOPES: Record<string, string> = { payment: 'core:payment_connections_read', whatsapp: 'core:whatsapp_connections_read', ai: 'core:ai_connections' };

export async function coreConnectionRoutes(app: FastifyInstance, d: { adminPool: Pool; vault: SecretVault; caller: (req: FastifyRequest) => Promise<AppCaller> }): Promise<void> {
  app.get('/internal/core/connections/:kind', async (req) => {
    const caller = await d.caller(req);
    const { kind } = z.object({ kind: z.string() }).parse(req.params);
    const scope = SCOPES[kind];
    if (!scope) throw new AppError(404, 'not_found', 'No such connection kind');
    if (!(appBySlug(caller.slug)?.permissions ?? []).includes(scope)) throw new AppError(403, 'forbidden_scope', `${caller.slug} may not do this (needs ${scope})`);
    const { id, all } = z.object({ id: z.string().uuid().optional(), all: z.enum(['1']).optional() }).parse(req.query);
    const rows = (await d.adminPool.query<{ id: string; provider: string; label: string | null; status: string; last_error: string | null; config: Record<string, unknown>; secret_enc: Buffer; key_version: number; wa: Record<string, unknown> | null }>(
      `SELECT c.id, c.provider, c.label, c.status, c.last_error, c.config, c.secret_enc, c.key_version,
              (SELECT jsonb_build_object('waAccountId', wa.id, 'phoneNumberId', wa.phone_number_id, 'wabaId', wa.waba_id, 'displayPhone', wa.display_phone)
                 FROM wa_accounts wa WHERE wa.connection_id = c.id) AS wa
         FROM connections c
        WHERE c.tenant_id=$1 AND c.kind=$2 AND (c.status='connected' OR ($4 AND c.status='error')) AND c.secret_enc IS NOT NULL AND ($3::uuid IS NULL OR c.id=$3) ORDER BY c.created_at, c.id`,
      [caller.tenantId, kind, id ?? null, all === '1' && kind === 'ai'])).rows;
    return { data: rows.map((r) => ({ id: r.id, provider: r.provider, label: r.label, status: r.status, lastError: r.last_error, config: { ...(r.config ?? {}), ...(r.wa ?? {}) },
      // the WhatsApp number's two-step PIN (Embedded Signup) stays in core: the app only sends messages
      secrets: (({ pin: _pin, ...s }) => s)(JSON.parse(d.vault.decrypt(r.secret_enc, r.key_version, `${caller.tenantId}:${r.id}`)) as Record<string, string>) })) };
  });

  app.post('/internal/core/connections/ai/:id/health', async (req) => {
    const caller = await d.caller(req);
    if (!(appBySlug(caller.slug)?.permissions ?? []).includes(SCOPES.ai!)) throw new AppError(403, 'forbidden_scope', `${caller.slug} may not do this (needs ${SCOPES.ai})`);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ status: z.enum(['connected', 'error']), error: z.string().max(200).nullable().default(null) }).strict().parse(req.body);
    const r = await d.adminPool.query(`UPDATE connections SET status=$3, last_error=$4, last_checked_at=now() WHERE id=$1 AND tenant_id=$2 AND kind='ai' AND status<>'disconnected'`,
      [id, caller.tenantId, b.status, b.error]);
    if (!r.rowCount) throw new AppError(404, 'not_found', 'Connection not found');
    return { ok: true };
  });
}
