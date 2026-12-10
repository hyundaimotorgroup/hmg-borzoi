import { isIP, SocketAddress } from 'node:net';

const TRUSTED_IP_HEADER = 'x-borzoi-client-ip';

export function getTrustedClientIp(headers: Pick<Headers, 'get'>): string | null {
  // Only enable this when the last trusted proxy overwrites this header and is
  // the sole way to reach the application.
  if (process.env.BORZOI_TRUST_PROXY_CLIENT_IP !== 'true') return null;

  const ip = headers.get(TRUSTED_IP_HEADER)?.trim();
  if (!ip || ip.includes('%')) return null;
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6) return null;

  const normalized = new SocketAddress({ address: ip, family: 'ipv6' }).address;
  return normalized.startsWith('::ffff:') ? normalized.slice('::ffff:'.length) : normalized;
}
