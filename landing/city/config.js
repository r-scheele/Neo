// Shared contract for the Neo city landing page.
//
// Every module (intent router, scenarios, conversation panel, 3D scene, lightweight
// map, analytics) reads districts, capabilities and availability from here. Add a
// capability by adding one entry; nothing else hardcodes product names or status.

/** Availability labels. Only claim what the repository actually ships. */
export const STATUS = {
  available: { label: "On WhatsApp", note: "You can do this on WhatsApp today." },
  beta: { label: "On WhatsApp, in beta", note: "You can do this on WhatsApp today. Some steps are still being tested." },
  preview: { label: "Preview only", note: "This isn't on WhatsApp yet. The preview uses sample data." },
  planned: { label: "Planned", note: "Not available yet." },
};

/**
 * City districts. `angle` places each district on a ring around the central Neo
 * landmark (radians, measured from +Z towards +X). The scene, the lightweight map
 * and the camera all derive positions from these values.
 */
export const CITY_RADIUS = 38;

export const DISTRICTS = [
  { id: "shopping", name: "Central Market", kind: "Market", angle: 0 },
  { id: "business", name: "Marina Offices", kind: "Offices", angle: Math.PI * 0.25 },
  { id: "logistics", name: "Wharf Road Depot", kind: "Depot", angle: Math.PI * 0.5 },
  { id: "stadium", name: "Unity Stadium", kind: "Stadium", angle: Math.PI * 0.75 },
  { id: "events", name: "Harmony Event Centre", kind: "Event centre", angle: Math.PI },
  { id: "travel", name: "Lagoon Motor Park", kind: "Motor park", angle: Math.PI * 1.25 },
  { id: "academy", name: "Bright Minds Academy", kind: "School", angle: Math.PI * 1.5 },
  { id: "homes", name: "Palm Grove Estate", kind: "Estate", angle: Math.PI * 1.75 },
];

export function districtById(id) {
  return DISTRICTS.find((district) => district.id === id);
}

/** World-space centre of a district on the ground plane. */
export function districtCentre(id) {
  const district = districtById(id);
  if (!district) return { x: 0, z: 0 };
  return { x: Math.sin(district.angle) * CITY_RADIUS, z: Math.cos(district.angle) * CITY_RADIUS };
}

/**
 * What a visitor can get done. `entry` is the canned WhatsApp opening message; the
 * visitor's own words are never placed in a link or sent anywhere.
 */
export const CAPABILITIES = {
  shop: {
    district: "shopping", title: "Shop for something", short: "Shop", status: "beta",
    entry: "Hi Neo, I want to shop for something.",
  },
  sell: {
    district: "shopping", title: "Sell from your chat", short: "Sell", status: "beta",
    entry: "Hi Neo, I want to start selling.",
  },
  homes: {
    district: "homes", title: "Find a home", short: "Homes", status: "beta",
    entry: "Hi Neo, I want to find a home.",
  },
  registration: {
    district: "stadium", title: "Create a registration", short: "Registration", status: "preview",
    entry: "Hi Neo, I want to create a registration.",
  },
  competition: {
    district: "stadium", title: "Run a competition", short: "Competition", status: "preview",
    entry: "Hi Neo, I want to organise a competition.",
  },
  academy: {
    district: "academy", title: "Collect school fees", short: "Academy", status: "preview",
    entry: "Hi Neo, I want to manage my school or academy.",
  },
  travel: {
    district: "travel", title: "Plan a group trip", short: "Travel", status: "preview",
    entry: "Hi Neo, I want to organise a trip.",
  },
  payments: {
    district: "business", title: "Collect payments", short: "Payments", status: "preview",
    entry: "Hi Neo, I want to collect payments.",
  },
  onboarding: {
    district: "business", title: "Take on new clients", short: "Onboarding", status: "preview",
    entry: "Hi Neo, I want to manage my business.",
  },
  events: {
    district: "events", title: "Sell event tickets", short: "Events", status: "preview",
    entry: "Hi Neo, I want to sell tickets for an event.",
  },
  delivery: {
    district: "logistics", title: "Track a delivery", short: "Delivery", status: "beta",
    entry: "Hi Neo, I want to track a delivery.",
  },
};

/** The choices Neo offers after "Hi" (WhatsApp list message, section 9). */
export const MENU = [
  { id: "shop", label: "Shop for something" },
  { id: "homes", label: "Find a home" },
  { id: "sell", label: "Sell from my chat" },
  { id: "registration", label: "Create a registration" },
  { id: "events", label: "Sell event tickets" },
  { id: "travel", label: "Plan a trip" },
  { id: "activities", label: "Things I've started" },
  { id: "more", label: "Something else" },
];

/** Example requests offered under the hero input and in the chat. */
export const EXAMPLES = [
  "Find a flat in Abuja",
  "I sell clothes",
  "Collect school fees",
  "Register teams for a football tournament",
];

/** Generic first message used by the primary "Chat with Neo" actions. */
export const DEFAULT_ENTRY = "Hi Neo";

/**
 * Build a WhatsApp link for the single configured Neo number. Returns undefined when
 * no number is configured in this environment, so callers render an honest
 * unavailable state instead of a broken link.
 */
export function whatsappHref(number, message = DEFAULT_ENTRY) {
  const digits = String(number ?? "").replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) return undefined;
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

/** True when Neo handles this capability on WhatsApp today (Available or Beta). */
export function onWhatsApp(capabilityId) {
  const status = CAPABILITIES[capabilityId]?.status;
  return status === "available" || status === "beta";
}

/**
 * The first message for a WhatsApp link. Only capabilities Neo handles today get their own
 * entry message; previews and planned work open a plain conversation so the link never
 * promises something WhatsApp cannot do yet.
 */
export function whatsappEntry(capabilityId) {
  return onWhatsApp(capabilityId) ? CAPABILITIES[capabilityId].entry : DEFAULT_ENTRY;
}

/** Analytics event names. Payloads never contain typed text, numbers or contact details. */
export const EVENTS = {
  view: "landing_viewed",
  heroCta: "hero_cta_selected",
  intent: "intent_submitted",
  district: "district_selected",
  demoStarted: "demo_started",
  demoCompleted: "demo_completed",
  businessType: "business_type_selected",
  capability: "capability_explored",
  whatsapp: "whatsapp_cta_selected",
  renderMode: "render_mode_selected",
  fallback: "graphics_fallback_activated",
  error: "runtime_error",
  performance: "performance_measured",
};
