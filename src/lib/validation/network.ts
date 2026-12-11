import dns from "node:dns";
import { BlockList, isIP, SocketAddress, type LookupFunction } from "node:net";

const blockedIpv4 = new BlockList();
blockedIpv4.addSubnet("0.0.0.0", 8);
blockedIpv4.addSubnet("10.0.0.0", 8);
blockedIpv4.addSubnet("100.64.0.0", 10);
blockedIpv4.addSubnet("127.0.0.0", 8);
blockedIpv4.addSubnet("169.254.0.0", 16);
blockedIpv4.addSubnet("172.16.0.0", 12);
blockedIpv4.addSubnet("192.0.0.0", 24);
blockedIpv4.addSubnet("192.0.2.0", 24);
blockedIpv4.addSubnet("192.88.99.0", 24);
blockedIpv4.addSubnet("192.168.0.0", 16);
blockedIpv4.addSubnet("198.18.0.0", 15);
blockedIpv4.addSubnet("198.51.100.0", 24);
blockedIpv4.addSubnet("203.0.113.0", 24);
blockedIpv4.addSubnet("224.0.0.0", 3);

const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");

const blockedIpv6 = new BlockList();
blockedIpv6.addSubnet("2001::", 23, "ipv6"); // protocol and transition assignments
blockedIpv6.addSubnet("2001:db8::", 32, "ipv6"); // documentation
blockedIpv6.addSubnet("2002::", 16, "ipv6"); // 6to4
blockedIpv6.addSubnet("3fff::", 20, "ipv6"); // documentation

export function isPrivateOrReservedIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return blockedIpv4.check(ip);
  if (family !== 6 || ip.includes("%")) return true;

  const normalized = new SocketAddress({ address: ip, family: "ipv6" }).address;
  if (normalized.startsWith("::ffff:")) {
    const ipv4 = normalized.slice("::ffff:".length);
    return isIP(ipv4) !== 4 || blockedIpv4.check(ipv4);
  }
  return !globalIpv6.check(normalized, "ipv6") || blockedIpv6.check(normalized, "ipv6");
}

/**
 * Resolves `hostname` (or parses it directly if it's already an IP literal) and
 * returns true if any resolved address is loopback/private/link-local/multicast/
 * reserved (including the 169.254.169.254 cloud metadata endpoint), or if
 * resolution fails. DNS is checked for every address (not just the first) to
 * guard against DNS-rebinding style bypasses.
 */
export async function isPrivateOrReservedHost(hostname: string): Promise<boolean> {
  const directIpVersion = isIP(hostname);
  if (directIpVersion) {
    return isPrivateOrReservedIp(hostname);
  }

  try {
    const addresses = await dns.promises.lookup(hostname, { all: true, verbatim: true });
    if (addresses.length === 0) return true;
    return addresses.some((addr) => isPrivateOrReservedIp(addr.address));
  } catch {
    return true;
  }
}

/**
 * Returns a `dns.lookup`-compatible function that rejects any resolved address
 * that is private/loopback/reserved, for use as the `lookup` option of
 * `http.request`/`https.request`/`net.createConnection`/`tls.connect`. Using
 * this as the *actual* resolver for the outgoing connection (rather than only
 * checking the hostname ahead of time with `isPrivateOrReservedHost`) closes
 * the DNS-rebinding gap where a hostname could resolve to a public IP at
 * validation time and a private/internal IP at connection time.
 */
export function createSafeLookup(): LookupFunction {
  return function safeLookup(hostname, lookupOptions, callback) {
    dns.lookup(hostname, { ...lookupOptions, all: true }, (err, addresses) => {
      if (err) return callback(err, "");

      const list = addresses as dns.LookupAddress[];
      if (list.length === 0) {
        return callback(new Error(`DNS lookup for ${hostname} returned no addresses`), "");
      }

      const blocked = list.find((addr) => isPrivateOrReservedIp(addr.address));
      if (blocked) {
        return callback(
          new Error(`Resolved address ${blocked.address} for ${hostname} is private, loopback, or reserved and is not allowed`),
          ""
        );
      }

      if (lookupOptions.all) {
        return callback(null, list);
      }

      const chosen = list.find((addr) => !lookupOptions.family || addr.family === lookupOptions.family) ?? list[0];
      callback(null, chosen.address, chosen.family);
    });
  };
}
