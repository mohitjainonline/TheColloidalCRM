// SSRF guard for tenant-supplied webhook URLs: https only, and the host must resolve to PUBLIC addresses only.
import { BlockList, isIP } from 'node:net';
import dns from 'node:dns';
import { request } from 'node:https';

const block = new BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) block.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['64:ff9b::', 96], ['100::', 64]] as const) block.addSubnet(a, p, 'ipv6');

export function isPublicIp(ip: string): boolean {
  const v = isIP(ip);
  if (!v) return false;
  if (v === 6) {
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip); // IPv4-mapped: judge the embedded v4 address
    if (m) return isPublicIp(m[1]!);
    if (/^::ffff:/i.test(ip)) return false;
  }
  return !block.check(ip, v === 4 ? 'ipv4' : 'ipv6');
}

export type Lookup = (host: string) => Promise<string[]>;
export const defaultLookup: Lookup = async (host) => (await dns.promises.lookup(host, { all: true })).map((a) => a.address);

/** Syntax + resolution check. Throws Error with a user-safe message. Returns the parsed URL. */
export async function assertPublicUrl(raw: string, lookup: Lookup = defaultLookup): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('Enter a full URL such as https://example.com/hooks/crm'); }
  if (u.protocol !== 'https:') throw new Error('Only https:// URLs are allowed');
  if (u.username || u.password) throw new Error('URLs with a username or password are not allowed');
  if (raw.length > 500) throw new Error('URL is too long');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) throw new Error('That address is not publicly reachable');
  let addrs: string[];
  try { addrs = isIP(host) ? [host] : await lookup(host); } catch { throw new Error('That host name does not resolve'); }
  if (!addrs.length || !addrs.every(isPublicIp)) throw new Error('That address is not publicly reachable');
  return u;
}

export interface SendResult { status: number }
export type Send = (url: string, headers: Record<string, string>, body: string, timeoutMs: number) => Promise<SendResult>;

/**
 * Real sender. The address check happens inside the connection's own DNS lookup, so the address that was validated is the one
 * that is connected to (no DNS-rebinding gap). Redirects are never followed; the response body is discarded.
 */
export const httpsSend: Send = (url, headers, body, timeoutMs) => new Promise((resolve, reject) => {
  const u = new URL(url);
  if (u.protocol !== 'https:') return reject(new Error('https only'));
  const req = request(u, {
    method: 'POST', timeout: timeoutMs,
    headers: { ...headers, 'content-length': Buffer.byteLength(body) },
    lookup: ((host: string, opts: { all?: boolean }, cb: (...a: any[]) => void) => {
      dns.lookup(host.replace(/^\[|\]$/g, ''), { all: true }, (err, addrs) => {
        if (err) return cb(err);
        if (!addrs.length || !addrs.every((a) => isPublicIp(a.address))) return cb(new Error('blocked address'));
        if (opts?.all) cb(null, addrs); else cb(null, addrs[0]!.address, addrs[0]!.family);
      });
    }) as never
  }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode ?? 0 })); });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', reject);
  req.end(body);
});

/** Resolve a database host name and require every address to be public. Returns the addresses (connect to one of these, not to the name). */
export async function resolvePublicHost(host: string, lookup: Lookup = defaultLookup): Promise<string[]> {
  const h = host.replace(/^\[|\]$/g, '');
  if (!h || h.length > 255 || /[\s/@]/.test(h)) throw new Error('Enter a valid host name');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) throw new Error('That address is not publicly reachable');
  let addrs: string[];
  try { addrs = isIP(h) ? [h] : await lookup(h); } catch { throw new Error('That host name does not resolve'); }
  if (!addrs.length || !addrs.every(isPublicIp)) throw new Error('That address is not publicly reachable');
  return addrs;
}
