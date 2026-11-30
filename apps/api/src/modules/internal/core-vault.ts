import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError, type SecretVault } from '@crm/shared';
import { appBySlug } from '../marketplace/registry.js';
import type { AppCaller } from './auth.js';

/**
 * Core's vault for apps (P19). An app keeps a secret of its own (e.g. a webhook endpoint's signing secret) in its store
 * only as a sealed value; MASTER_KEY never leaves core.
 *   POST /internal/core/vault/seal   {ref, value}  -> {sealed}     scope core:vault
 *   POST /internal/core/vault/open   {ref, sealed} -> {value}      scope core:vault
 * A sealed value is bound to the workspace, the app and the ref (AES-GCM associated data): it opens only for that same
 * app, in that same workspace, for that same ref. Key rotation works as for connections (the key version is inside).
 */
export const VAULT = 'core:vault';

export async function coreVaultRoutes(app: FastifyInstance, d: { vault: SecretVault; caller: (req: FastifyRequest) => Promise<AppCaller> }): Promise<void> {
  const allowed = async (req: FastifyRequest) => {
    const c = await d.caller(req);
    if (!(appBySlug(c.slug)?.permissions ?? []).includes(VAULT)) throw new AppError(403, 'forbidden_scope', `${c.slug} may not do this (needs ${VAULT})`);
    return c;
  };
  const ref = z.string().regex(/^[A-Za-z0-9:_-]{1,120}$/);
  const aad = (c: AppCaller, r: string) => `${c.tenantId}:app:${c.slug}:${r}`;

  app.post('/internal/core/vault/seal', async (req) => {
    const c = await allowed(req);
    const b = z.object({ ref, value: z.string().min(1).max(4000) }).strict().parse(req.body);
    const { data, keyVersion } = d.vault.encrypt(b.value, aad(c, b.ref));
    return { sealed: `v1.${keyVersion}.${data.toString('base64')}` };
  });

  app.post('/internal/core/vault/open', async (req) => {
    const c = await allowed(req);
    const b = z.object({ ref, sealed: z.string().max(8000) }).strict().parse(req.body);
    const m = /^v1\.(\d+)\.([A-Za-z0-9+/=]+)$/.exec(b.sealed);
    if (!m) throw new AppError(400, 'bad_sealed_value', 'Not a sealed value');
    try { return { value: d.vault.decrypt(Buffer.from(m[2]!, 'base64'), Number(m[1]), aad(c, b.ref)) }; }
    catch { throw new AppError(400, 'bad_sealed_value', 'This value does not open here'); }   // another workspace, app or ref
  });
}
