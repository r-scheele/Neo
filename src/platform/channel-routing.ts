import type { VersionedContractId } from "./domain-tools";

export const CHANNEL_ROUTE_SCHEMA_VERSION = "neo-channel-route-v1" as const;

export type ChannelRouteOperationalProfile = {
  displayAddress: string;
  credentialProfileId: string;
  credentialVersion: string;
  featureProfileId: string;
  templateProfileId: string;
  flowProfileId: string;
  evidenceProfileId: string;
};

export type ChannelRoute = {
  schemaVersion: typeof CHANNEL_ROUTE_SCHEMA_VERSION;
  routeId: string;
  channel: string;
  provider: string;
  accountId: string;
  addressId: string;
  tenantId: string;
  domain: string;
  environment: string;
  eventContractVersion: VersionedContractId;
  turnContractVersion: VersionedContractId;
  operationalProfile: ChannelRouteOperationalProfile;
  enabled: boolean;
};

export type ChannelAddress = Pick<ChannelRoute, "channel" | "provider" | "accountId" | "addressId" | "environment">;
export type ChannelRouteDirectory = ReadonlyMap<string, ChannelRoute>;

export class PlatformChannelRouteError extends Error {
  constructor(
    public readonly code: "invalid_route" | "duplicate_route" | "unknown_route" | "disabled_route",
    message: string,
  ) {
    super(message);
    this.name = "PlatformChannelRouteError";
  }
}

export function defineChannelRoute(route: ChannelRoute): ChannelRoute {
  if (route.schemaVersion !== CHANNEL_ROUTE_SCHEMA_VERSION
    || !isStableId(route.routeId)
    || ![route.channel, route.provider, route.accountId, route.addressId, route.tenantId, route.domain, route.environment].every(isBoundedValue)
    || !isVersion(route.eventContractVersion)
    || !isVersion(route.turnContractVersion)
    || !isOperationalProfile(route.operationalProfile)) {
    throw new PlatformChannelRouteError("invalid_route", "Channel routes require stable identity, address, environment, and version bindings.");
  }
  return Object.freeze({ ...route, operationalProfile: Object.freeze({ ...route.operationalProfile }) });
}

export function createChannelRouteDirectory(...routes: ChannelRoute[]): ChannelRouteDirectory {
  const directory = new Map<string, ChannelRoute>();
  const routeIds = new Set<string>();
  const providerAddresses = new Set<string>();
  const displayAddresses = new Set<string>();
  for (const route of routes) {
    const validated = defineChannelRoute(route);
    const key = channelRouteKey(validated);
    const providerAddress = [validated.channel, validated.provider, validated.environment, validated.addressId].join(":");
    const displayAddress = [validated.channel, validated.provider, validated.environment, validated.operationalProfile.displayAddress].join(":");
    if (directory.has(key)
      || routeIds.has(validated.routeId)
      || providerAddresses.has(providerAddress)
      || displayAddresses.has(displayAddress)) {
      throw new PlatformChannelRouteError("duplicate_route", `Channel route ${validated.routeId} conflicts with another registered address.`);
    }
    directory.set(key, validated);
    routeIds.add(validated.routeId);
    providerAddresses.add(providerAddress);
    displayAddresses.add(displayAddress);
  }
  return directory;
}

export function channelRoutesById(directory: ChannelRouteDirectory | undefined): ReadonlyMap<string, ChannelRoute> {
  return new Map([...(directory?.values() ?? [])].map((route) => [route.routeId, route]));
}

export function resolveChannelRoute(directory: ChannelRouteDirectory, address: ChannelAddress): ChannelRoute {
  if (![address.channel, address.provider, address.accountId, address.addressId, address.environment].every(isBoundedValue)) {
    throw new PlatformChannelRouteError("unknown_route", "Channel address is incomplete.");
  }
  const route = directory.get(channelRouteKey(address));
  if (!route) throw new PlatformChannelRouteError("unknown_route", "No channel route is registered for this address and environment.");
  if (!route.enabled) throw new PlatformChannelRouteError("disabled_route", `Channel route ${route.routeId} is disabled.`);
  return route;
}

export function channelRouteKey(route: ChannelAddress): string {
  return [route.channel, route.provider, route.accountId, route.addressId, route.environment].join(":");
}

function isStableId(value: string): boolean {
  return /^[a-z][a-z0-9-]{0,63}$/.test(value);
}

function isBoundedValue(value: string): boolean {
  return value.trim().length > 0 && value.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(value);
}

function isVersion(value: string): value is VersionedContractId {
  return /^[a-z][a-z0-9._-]*-v[1-9][0-9]*$/.test(value);
}

function isOperationalProfile(value: ChannelRouteOperationalProfile): boolean {
  return Boolean(value)
    && (value.displayAddress === "unconfigured" || /^\+[1-9]\d{7,14}$/.test(value.displayAddress))
    && [value.credentialProfileId, value.credentialVersion, value.featureProfileId, value.templateProfileId, value.flowProfileId, value.evidenceProfileId].every(isStableId);
}
