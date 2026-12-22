import { isIP } from "node:net";
import { isPublicOutboundAddress } from "../shared/guarded-https";

export { resolveDualStackDns as resolveProviderAddresses } from "../shared/guarded-https";

export type ProviderDnsLookup = (hostname: string) => Promise<readonly string[]>;

export function parseProviderOrigin(value: string): URL | undefined {
  // Origin-only syntax keeps URL credentials, fragments, query tokens and path templates out.
  if (!/^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]{1,5})?\/?$/i.test(value)) return;
  const url = URL.parse(value);
  if (!url || url.port === "0") return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return isPublicOutboundAddress(host) ? url : undefined;
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host)
    || /(?:^|\.)(?:local|localhost|localdomain|internal|home\.arpa|onion)$/.test(host)) return;
  return url;
}

export async function providerOriginIsPublic(url: URL, resolve: ProviderDnsLookup): Promise<boolean> {
  if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) return true;
  try {
    const addresses = await resolve(url.hostname);
    return addresses.length > 0 && addresses.every(isPublicOutboundAddress);
  } catch {
    return false;
  }
}
