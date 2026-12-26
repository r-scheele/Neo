export type NeoBrandId = "neo" | "commerce" | "homes";

export type NeoBrand = {
  id: NeoBrandId;
  name: string;
  tagline: string;
  logoPath: string;
  markPath: string;
  landingPath: string;
  whatsappDisplayName?: string;
  themeColor: string;
};

export type NeoBrandHostnames = {
  parent: string;
  commerce: string;
  homes: string;
  legacyCommerce?: string;
};

export const DEFAULT_NEO_BRAND_HOSTNAMES: Readonly<NeoBrandHostnames> = Object.freeze({
  parent: "withneo.app",
  commerce: "shop.withneo.app",
  homes: "homes.withneo.app",
  legacyCommerce: "shopwithneo.com",
});

export const CANONICAL_NEO_BRAND_SITE_URLS: Readonly<Record<NeoBrandId, string>> = Object.freeze({
  neo: "https://withneo.app",
  commerce: "https://shop.withneo.app",
  homes: "https://homes.withneo.app",
});

const BRANDS: Readonly<Record<NeoBrandId, NeoBrand>> = Object.freeze({
  neo: {
    id: "neo",
    name: "Neo",
    tagline: "One conversation. Whatever you need.",
    logoPath: "/assets/brand/neo/neo-logo.png",
    markPath: "/assets/brand/neo/neo-mark.png",
    landingPath: "/",
    themeColor: "#126b8e",
  },
  commerce: {
    id: "commerce",
    name: "Neo Commerce",
    tagline: "Buy and sell on WhatsApp.",
    logoPath: "/assets/brand/neo/neo-logo.png",
    markPath: "/assets/brand/neo/neo-mark.png",
    landingPath: "/commerce",
    whatsappDisplayName: "Neo",
    themeColor: "#ef5b24",
  },
  homes: {
    id: "homes",
    name: "Neo Homes",
    tagline: "Private home discovery and introductions.",
    logoPath: "/assets/brand/neo/neo-logo.png",
    markPath: "/assets/brand/neo/neo-mark.png",
    landingPath: "/homes",
    whatsappDisplayName: "Neo",
    themeColor: "#10a99a",
  },
});

export function neoBrand(id: NeoBrandId): NeoBrand {
  return BRANDS[id];
}

/** One Neo number serves every domain. Staging's own number carries a different name so testers can tell the chats apart. */
export function expectedWhatsAppDisplayName(domain: string, environment: string | undefined): string | undefined {
  const name = neoBrandForDomain(domain).whatsappDisplayName;
  return name && environment?.trim() === "staging" ? "Neo Test" : name;
}

export function canonicalNeoBrandSiteUrl(id: NeoBrandId): string {
  return CANONICAL_NEO_BRAND_SITE_URLS[id];
}

export function neoBrandForDomain(domain: string): NeoBrand {
  if (domain === "commerce" || domain === "homes") return BRANDS[domain];
  return BRANDS.neo;
}

export function neoBrandForHostname(hostname: string | undefined, hosts: NeoBrandHostnames = DEFAULT_NEO_BRAND_HOSTNAMES): NeoBrandId | undefined {
  const normalized = normalizeHostname(hostname);
  if (!normalized) return undefined;
  if (normalized === normalizeHostname(hosts.parent)) return "neo";
  if (normalized === normalizeHostname(hosts.commerce)) return "commerce";
  if (normalized === normalizeHostname(hosts.homes)) return "homes";
  return undefined;
}

export function isLegacyCommerceHostname(hostname: string | undefined, hosts: NeoBrandHostnames = DEFAULT_NEO_BRAND_HOSTNAMES): boolean {
  const normalized = normalizeHostname(hostname);
  const legacy = normalizeHostname(hosts.legacyCommerce);
  return Boolean(normalized && legacy && (normalized === legacy || normalized === `www.${legacy}`));
}

function normalizeHostname(hostname: string | undefined): string | undefined {
  const normalized = hostname?.trim().toLowerCase().replace(/\.$/, "");
  return normalized || undefined;
}
