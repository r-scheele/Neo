// The shapes the Neo Homes access pass feature reads. They mirror the
// backend projections in `src/verticals/homes/mobile-access-passes` exactly, so
// the app never invents an offer, a price or a benefit.

export type AccessPassBenefitCode =
  | "instant_alerts"
  | "early_access"
  | "priority_processing"
  | "additional_active_searches";

export type AccessPassBenefit = {
  code: AccessPassBenefitCode;
  label: string;
  detail: string;
  effect: Record<string, number | string>;
};

export type AccessPassOffer = {
  id: string;
  title: string;
  summary: string;
  productCode: string;
  productVersion: number;
  durationHours: number;
  amountMinorUnits: number;
  currency: string;
  benefits: AccessPassBenefit[];
};

export type AccessPassGrantSummary = {
  grantId: string;
  productCode: string;
  benefits: AccessPassBenefitCode[];
  startsAt?: string;
  expiresAt?: string;
};

export type AccessPassActivePass = {
  benefits: AccessPassBenefit[];
  grants: AccessPassGrantSummary[];
  expiresAt?: string;
};

export type AccessPassPolicy = {
  instantAlerts: boolean;
  standardAlertDelayMinutes: number;
  earlyAccessMinutes: number;
  priority: number;
  extraActiveSearches: number;
  maxActiveSearches: number;
};

export type AccessPassCapacity = {
  active: number;
  allowed: number;
  extraActiveSearches: number;
};

export type AccessPassOverview = {
  offers: AccessPassOffer[];
  /** The participant's unfinished checkout, when there is one. */
  openCheckout: AccessPassCheckout | null;
  activePass: AccessPassActivePass | null;
  policy: AccessPassPolicy;
  capacity: AccessPassCapacity;
};

export type AccessPassCheckoutStatus =
  | "pending"
  | "awaiting_payment"
  | "paid"
  | "active"
  | "failed"
  | "expired"
  | "refunded";

export type AccessPassCheckout = {
  id: string;
  status: AccessPassCheckoutStatus;
  offerId: string;
  offerTitle: string;
  durationHours: number;
  amountMinorUnits: number;
  currency: string;
  benefits: AccessPassBenefit[];
  provider?: string;
  providerCheckoutUrl?: string;
  failureCode?: string;
  expiresAt: string;
  paidAt?: string;
  activatedAt?: string;
  refundedAt?: string;
  grantExpiresAt?: string;
  createdAt: string;
};

export type AccessPassHistory = {
  checkouts: AccessPassCheckout[];
};
