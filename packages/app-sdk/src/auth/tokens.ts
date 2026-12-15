import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto';

/**
 * Short-lived internal tokens (JWT, EdDSA / Ed25519), built on node:crypto only.
 *   core -> app : iss "core",      aud "<app slug>", sub "user:<id>" | "core" | "app:<caller>"
 *   app  -> core: iss "app:<slug>", aud "core",       sub "app:<slug>"
 * Only our exact header is accepted, so there is no algorithm confusion ("none", HS256 with a public key...).
 */
export interface InternalClaims {
  iss: string; aud: string; sub: string;
  tid: string;                       // tenant (workspace) id; the only source of tenant identity inside an app
  uid?: string; roles?: string[];
  perms?: string[];                  // the person's permissions in this workspace (e.g. 'order.create'), set by core
  vis?: Record<string, string>;      // N1b: whose records the person sees, per module ('*' or packed user ids; auth/visibility.ts)
  vsw?: string[];                    // N1b: switches that are on for the person (e.g. 'export')
  mode?: 'full' | 'read_only';       // entitlement decided by core (read_only = subscription lapsed)
  scopes?: string[];
  iat: number; exp: number; jti: string;
}
export type ClaimsInput = Omit<InternalClaims, 'iat' | 'exp' | 'jti'>;
export type KeyInput = KeyObject | string;   // KeyObject or PEM text

export class TokenError extends Error { constructor(m: string) { super(m); this.name = 'TokenError'; } }

const HEADER = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' })).toString('base64url');
const privKey = (k: KeyInput) => (typeof k === 'string' ? createPrivateKey(k) : k);
const pubKey = (k: KeyInput) => (typeof k === 'string' ? createPublicKey(k) : k);

/** A key from an environment variable: PEM text (literal "\n" allowed) or base64 of the PEM (what deploy/gen-app-keys.mjs writes). */
export function keyFromEnv(v: string): string {
  const t = v.trim();
  return t.includes('BEGIN') ? t.replace(/\\n/g, '\n') : Buffer.from(t, 'base64').toString('utf8');
}

export function generateKeyPair(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
}

export function signToken(key: KeyInput, claims: ClaimsInput, ttlSec = 60): string {
  const now = Math.floor(Date.now() / 1000);
  const body = Buffer.from(JSON.stringify({ ...claims, iat: now, exp: now + ttlSec, jti: randomUUID() })).toString('base64url');
  const sig = sign(null, Buffer.from(`${HEADER}.${body}`), privKey(key));
  return `${HEADER}.${body}.${sig.toString('base64url')}`;
}

export interface VerifyExpect { aud: string; iss?: string | ((iss: string) => boolean); clockSkewSec?: number }

export function verifyToken(key: KeyInput, token: string, expect: VerifyExpect): InternalClaims {
  const parts = token.split('.');
  if (parts.length !== 3) throw new TokenError('malformed token');
  const [h, b, s] = parts as [string, string, string];
  if (h !== HEADER) throw new TokenError('unsupported token header');
  if (!verify(null, Buffer.from(`${h}.${b}`), pubKey(key), Buffer.from(s, 'base64url'))) throw new TokenError('bad signature');
  let c: InternalClaims;
  try { c = JSON.parse(Buffer.from(b, 'base64url').toString('utf8')) as InternalClaims; } catch { throw new TokenError('malformed claims'); }
  for (const f of ['iss', 'aud', 'sub', 'tid'] as const) if (typeof c[f] !== 'string' || !c[f]) throw new TokenError(`missing ${f}`);
  if (typeof c.exp !== 'number' || typeof c.iat !== 'number') throw new TokenError('missing exp/iat');
  const now = Math.floor(Date.now() / 1000), skew = expect.clockSkewSec ?? 5;
  if (c.exp < now - skew) throw new TokenError('token expired');
  if (c.iat > now + skew) throw new TokenError('token issued in the future');
  if (c.aud !== expect.aud) throw new TokenError('wrong audience');
  if (expect.iss !== undefined && !(typeof expect.iss === 'string' ? c.iss === expect.iss : expect.iss(c.iss))) throw new TokenError('wrong issuer');
  if (c.mode !== undefined && c.mode !== 'full' && c.mode !== 'read_only') throw new TokenError('bad mode');
  return c;
}
