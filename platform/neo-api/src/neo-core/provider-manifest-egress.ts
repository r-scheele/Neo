import { Resolver } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

const specialUse = new BlockList();
// IANA special-purpose ranges plus multicast and cloud service addresses.
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3], ["168.63.129.16", 32],
] as const) specialUse.addSubnet(address, prefix, "ipv4");

for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) specialUse.addSubnet(address, prefix, "ipv6");

const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");

export function isPublicProviderAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !specialUse.check(address, "ipv4");
  return family === 6 && !address.includes("%")
    && globalIPv6.check(address, "ipv6") && !specialUse.check(address, "ipv6");
}

export type ProviderDnsLookup = (hostname: string) => Promise<readonly string[]>;

export const resolveProviderAddresses: ProviderDnsLookup = async (hostname) => {
  const resolver = new Resolver({ timeout: 1500, tries: 1 });
  const records = await Promise.all([resolver.resolve4(hostname), resolver.resolve6(hostname)].map(async (query) => {
    try {
      return await query;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENODATA") return [];
      throw error;
    }
  }));
  return records.flat();
};

export function parseProviderOrigin(value: string): URL | undefined {
  // Origin-only syntax keeps URL credentials, fragments, query tokens and path templates out.
  if (!/^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]{1,5})?\/?$/i.test(value)) return;
  const url = URL.parse(value);
  if (!url || url.port === "0") return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return isPublicProviderAddress(host) ? url : undefined;
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host)
    || /(?:^|\.)(?:local|localhost|localdomain|internal|home\.arpa|onion)$/.test(host)) return;
  return url;
}

export async function providerOriginIsPublic(url: URL, resolve: ProviderDnsLookup): Promise<boolean> {
  if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) return true;
  try {
    const addresses = await resolve(url.hostname);
    return addresses.length > 0 && addresses.every(isPublicProviderAddress);
  } catch {
    return false;
  }
}
