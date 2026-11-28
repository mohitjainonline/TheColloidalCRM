import { createPublicKey, type KeyObject } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { verifyToken } from '@crm/app-sdk';
import { AppError } from '@crm/shared';

/**
 * App -> core authentication. Each app container holds its own Ed25519 private key; core knows the matching public keys
 * (APP_PUBLIC_KEYS). A call carries `Authorization: Bearer <token>` with iss "app:<slug>", aud "core", tid = the workspace.
 * /internal/* is never reachable from the internet (Caddy refuses it); this check is the second line.
 */
export interface AppCaller { slug: string; tenantId: string; userId?: string }

export function parseAppKeys(v: string): Map<string, KeyObject> {
  const m = new Map<string, KeyObject>();
  for (const part of v.split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    const slug = part.slice(0, i), b64 = part.slice(i + 1);
    if (i < 1 || !/^[a-z][a-z0-9-]{1,30}$/.test(slug)) throw new Error(`APP_PUBLIC_KEYS: bad entry for "${slug || part.slice(0, 20)}"`);
    const key = createPublicKey(Buffer.from(b64, 'base64').toString('utf8'));
    if (key.asymmetricKeyType !== 'ed25519') throw new Error(`APP_PUBLIC_KEYS: ${slug} is not an Ed25519 public key`);
    m.set(slug, key);
  }
  return m;
}

export function appCaller(keys: Map<string, KeyObject>, req: FastifyRequest): AppCaller {
  const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
  let iss = '';
  try { iss = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')).iss ?? ''; } catch { /* refused below */ }
  const slug = iss.startsWith('app:') ? iss.slice(4) : '';
  const key = keys.get(slug);
  if (!key) throw new AppError(401, 'unauthenticated', 'Unknown app');
  try {
    const c = verifyToken(key, token, { aud: 'core', iss: `app:${slug}` });
    return { slug, tenantId: c.tid, userId: c.uid };
  } catch { throw new AppError(401, 'unauthenticated', 'Invalid app token'); }
}
