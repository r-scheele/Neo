import type { LocalUser } from "@/lib/auth/user";

export type HomesStaffRole = "super_admin" | "ops_admin" | "support_admin";

export type HomesMobileSession = {
  sessionId: string;
  tenantId: string;
  routeId: string;
  participantId: string;
  canonicalPhone: string;
  conversationIdentity: string;
  displayName: string | null;
  userId?: string | null;
  staffRole?: HomesStaffRole | null;
  isStaff: boolean;
  platform: "native" | "web";
  createdAt: string;
  expiresAt: string;
};

export type HomesAuthChallenge = {
  ok: true;
  challengeId: string;
  canonicalPhone: string;
  maskedPhone: string;
  expiresAt: string;
  deliveryChannel: "whatsapp";
  /** Only present when the local delivery adapter cannot send a real WhatsApp message. */
  verificationCodePreview?: string;
};

export type HomesOverviewSearch = {
  id: string;
  status: string;
  apartmentType: string | null;
  areaLabel: string | null;
  hardRequirements: string | null;
  preferences: string | null;
  maxRentMinorUnits: number | null;
  currency: string | null;
  maxRentPeriod: string | null;
  maxUpfrontMinorUnits: number | null;
  moveInStart: string | null;
  moveInEnd: string | null;
  notificationConsent: boolean;
  version: number;
  updatedAt: string;
};

export type HomesOverviewListing = {
  id: string;
  status: string;
  apartmentType: string | null;
  rentMinorUnits: number | null;
  currency: string | null;
  rentPeriod: string | null;
  areaLabel: string | null;
  hasExactLocation: boolean;
  version: number;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type HomesOverviewMatch = {
  id: string;
  listingId: string;
  subscriptionId: string;
  role: "seeker" | "lister";
  status: string;
  annualTotalMinorUnits: number;
  distanceKm: number | null;
  distanceEvidenceType: string | null;
  createdAt: string;
};

export type HomesOverviewInterest = {
  id: string;
  matchId: string;
  listingId: string;
  status: string;
  expressedAt: string | null;
  updatedAt: string;
};

export type HomesOverviewConsent = {
  id: string;
  matchId: string;
  party: "seeker" | "lister";
  status: string;
  consentedAt: string | null;
};

export type HomesOverviewIntroduction = {
  id: string;
  matchId: string;
  listingId: string;
  status: string;
  introducedAt: string;
};

export type HomesOverviewVisit = {
  id: string;
  matchId: string;
  status: string;
  slotAt: string | null;
  chargesText: string;
  version: number;
};

export type HomesOverviewAccessGrant = {
  id: string;
  status: string;
  benefits: string[];
  source: string;
  startsAt: string | null;
  expiresAt: string | null;
};

export type HomesParticipantOverview = {
  participantId: string;
  tenantId: string;
  canonicalPhone: string;
  maskedPhone: string;
  displayName: string | null;
  participantCreatedAt: string;
  searches: HomesOverviewSearch[];
  listings: HomesOverviewListing[];
  matches: HomesOverviewMatch[];
  interests: HomesOverviewInterest[];
  consents: HomesOverviewConsent[];
  introductions: HomesOverviewIntroduction[];
  visits: HomesOverviewVisit[];
  accessGrants: HomesOverviewAccessGrant[];
  counts: {
    searches: number;
    listings: number;
    matches: number;
    interests: number;
    introductions: number;
    visits: number;
    activeAccessGrants: number;
  };
};

export type HomesSessionResponse = {
  ok: boolean;
  user: LocalUser | null;
  session: HomesMobileSession | null;
  overview: HomesParticipantOverview | null;
  token?: string;
};

export type HomesApiError = {
  ok: false;
  error: string;
  message?: string;
};
