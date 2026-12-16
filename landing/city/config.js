// Shared contract for the Neo city landing page.
//
// Every module (intent router, scenarios, conversation panel, 3D scene, lightweight
// map, analytics) reads districts, capabilities and availability from here. Add a
// capability by adding one entry; nothing else hardcodes product names or status.

/** Availability labels. Only claim what the repository actually ships. */
export const STATUS = {
  available: { label: "Available", note: "Live for everyone." },
  beta: { label: "Beta", note: "Open for testing on WhatsApp. Some steps are still gated." },
  preview: { label: "Interactive preview", note: "A demonstration of work in progress. Nothing is sent or charged." },
  planned: { label: "Planned", note: "On the roadmap. Not available yet." },
};

/**
 * City districts. `angle` places each district on a ring around the central Neo
 * landmark (radians, measured from +Z towards +X). The scene, the lightweight map
 * and the camera all derive positions from these values.
 */
export const CITY_RADIUS = 38;

export const DISTRICTS = [
  { id: "shopping", name: "Market Square", kind: "Shopping district", angle: 0, colour: "#ef5b24", blurb: "Shops, stalls and storefronts where people find products and merchants take orders." },
  { id: "business", name: "Marina Office Quarter", kind: "Business district", angle: Math.PI * 0.25, colour: "#a3b8ff", blurb: "Offices where teams onboard clients, approve work and collect payments." },
  { id: "logistics", name: "Harbour Logistics Hub", kind: "Logistics hub", angle: Math.PI * 0.5, colour: "#f2c14e", blurb: "Warehouses, vans and dispatch riders that move orders to doorsteps." },
  { id: "stadium", name: "Unity Stadium", kind: "Football stadium", angle: Math.PI * 0.75, colour: "#7bd389", blurb: "Competitions where teams register players, pay fees and get approved." },
  { id: "events", name: "Eko Event Centre", kind: "Event centre", angle: Math.PI, colour: "#ff6fa5", blurb: "Concerts, conferences and celebrations with tickets, guest lists and check-in." },
  { id: "travel", name: "Lagoon Travel Centre", kind: "Travel centre", angle: Math.PI * 1.25, colour: "#5cc8ff", blurb: "Group trips with traveller registration, documents and instalments." },
  { id: "academy", name: "Bright Minds Academy", kind: "School and academy", angle: Math.PI * 1.5, colour: "#b48cff", blurb: "Admissions, tuition instalments, attendance and parent updates." },
  { id: "homes", name: "Palm Grove Residences", kind: "Residential district", angle: Math.PI * 1.75, colour: "#10a99a", blurb: "Flats and houses where renters search, compare and book inspections." },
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
    promise: "Describe what you want. Neo shows matching products with prices and stock, then you order in the chat.",
  },
  sell: {
    district: "shopping", title: "Sell or manage my business", short: "Sell", status: "beta",
    entry: "Hi Neo, I want to start selling.",
    promise: "Add products by chat, receive orders, and keep track of stock and sales without another app.",
  },
  homes: {
    district: "homes", title: "Find a home", short: "Homes", status: "beta",
    entry: "Hi Neo, I want to find a home.",
    promise: "Search by area and budget, compare listings and book an inspection. Contacts are shared only when both sides agree.",
  },
  registration: {
    district: "stadium", title: "Create a registration", short: "Registration", status: "preview",
    entry: "Hi Neo, I want to create a registration.",
    promise: "Describe who should register and what they pay. Neo prepares the form, payments and approvals.",
  },
  competition: {
    district: "stadium", title: "Organise a competition", short: "Competition", status: "preview",
    entry: "Hi Neo, I want to organise a competition.",
    promise: "Team and player registration, documents, fees, approvals and a live dashboard from one description.",
  },
  academy: {
    district: "academy", title: "Run a school or academy", short: "Academy", status: "preview",
    entry: "Hi Neo, I want to manage my school or academy.",
    promise: "Admissions, tuition instalments, student records and parent updates from one conversation.",
  },
  travel: {
    district: "travel", title: "Plan a group trip", short: "Travel", status: "preview",
    entry: "Hi Neo, I want to organise a trip.",
    promise: "Traveller sign-up, document collection, instalments and itinerary reminders for the whole group.",
  },
  payments: {
    district: "business", title: "Collect payments", short: "Payments", status: "preview",
    entry: "Hi Neo, I want to collect payments.",
    promise: "Payment requests, instalments and polite reminders, with every payment checked before it is marked paid.",
  },
  onboarding: {
    district: "business", title: "Onboard clients", short: "Onboarding", status: "preview",
    entry: "Hi Neo, I want to manage my business.",
    promise: "Client forms, document collection, team approval and automatic confirmations.",
  },
  events: {
    district: "events", title: "Organise an event", short: "Events", status: "preview",
    entry: "Hi Neo, I want to sell tickets for an event.",
    promise: "Tickets, guest registration, payment tracking, reminders and check-in at the door.",
  },
  delivery: {
    district: "logistics", title: "Arrange a delivery", short: "Delivery", status: "beta",
    entry: "Hi Neo, I want to track a delivery.",
    promise: "Order fulfilment and delivery updates in the same chat where the order was placed.",
  },
};

export const CAPABILITY_IDS = Object.keys(CAPABILITIES);

/** The choices Neo offers after "Hi" (WhatsApp list message, section 9). */
export const MENU = [
  { id: "shop", label: "Shop for something" },
  { id: "homes", label: "Find a home" },
  { id: "sell", label: "Sell or manage my business" },
  { id: "registration", label: "Create a registration" },
  { id: "events", label: "Organise an event" },
  { id: "travel", label: "Plan a trip" },
  { id: "activities", label: "View my activities" },
  { id: "more", label: "Explore more" },
];

/** Example requests offered under the hero input (section 28) and in the chat. */
export const EXAMPLES = [
  "Find me a house",
  "I want to sell clothes",
  "I want to organise a football competition",
  "I run a school",
  "I want to organise a trip",
  "I want to collect payments",
  "I want to sell tickets",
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
