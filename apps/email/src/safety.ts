// SSRF guard for the mail servers a subscriber types in: the host must resolve to PUBLIC addresses only, and only the
// usual mail ports are allowed. The connection then goes to the address that was checked (no DNS-rebinding gap), with
// the host name kept for TLS (certificate check and SNI).
import { BlockList, isIP } from 'node:net';
import dns from 'node:dns';

const block = new BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) block.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['64:ff9b::', 96], ['100::', 64]] as const) block.addSubnet(a, p, 'ipv6');

export function isPublicIp(ip: string): boolean {
  const v = isIP(ip);
  if (!v) return false;
  if (v === 6) {
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (m) return isPublicIp(m[1]!);
    if (/^::ffff:/i.test(ip)) return false;
  }
  return !block.check(ip, v === 4 ? 'ipv4' : 'ipv6');
}

export type Lookup = (host: string) => Promise<string[]>;
export const defaultLookup: Lookup = async (host) => (await dns.promises.lookup(host, { all: true })).map((a) => a.address);

export const IMAP_PORTS = [993];
export const SMTP_PORTS = [465, 587];
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/** A mail server the app may connect to: a public DNS name (no IP literals), an allowed port, resolving to public
 *  addresses only. Returns the address to connect to. Throws Error with a message safe to show. */
export async function checkMailHost(host: string, port: number, kind: 'imap' | 'smtp', lookup: Lookup = defaultLookup): Promise<{ host: string; address: string; port: number }> {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (!HOST.test(h) || isIP(h)) throw new Error(`Enter the ${kind.toUpperCase()} server as a name, like ${kind === 'imap' ? 'imap' : 'smtp'}.example.com`);
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) throw new Error('That server is not publicly reachable');
  const ports = kind === 'imap' ? IMAP_PORTS : SMTP_PORTS;
  if (!ports.includes(port)) throw new Error(kind === 'imap' ? 'IMAP must use SSL/TLS on port 993' : 'SMTP must use port 465 (SSL/TLS) or 587 (STARTTLS)');
  let addrs: string[];
  try { addrs = await lookup(h); } catch { throw new Error(`The ${kind.toUpperCase()} server name does not resolve`); }
  if (!addrs.length || !addrs.every(isPublicIp)) throw new Error('That server is not publicly reachable');
  return { host: h, address: addrs[0]!, port };
}
