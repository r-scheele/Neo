import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  executePersonaScenario,
  PERSONA_EVIDENCE_SLOTS,
  PERSONA_FAILURE_VARIANTS,
  PERSONA_GROUPS,
  PERSONA_ROLES,
  PERSONA_SCENARIO_SCHEMA_VERSION,
  type PersonaEvidenceReference,
  type PersonaGroup,
  type PersonaRole,
  type PersonaScenario,
} from "./contracts";

type ScenarioDefinition = {
  id: string;
  role: PersonaRole;
  group: PersonaGroup;
  capability: string;
  requiredAssertion: string;
  primary: PersonaEvidenceReference;
  boundary?: PersonaEvidenceReference;
};

const evidence = (file: string, testName: string): PersonaEvidenceReference => ({ file, testName });

const definitions: ScenarioDefinition[] = [
  {
    id: "B01", role: "buyer", group: "buyer-discovery", capability: "Capability and help routing",
    requiredAssertion: "A capability question returns the concise Neo overview, clears stale clarification, and routes a subsequent commerce request correctly.",
    primary: evidence("test/whatsapp.test.ts", "capability questions return a concise overview and reset clarification state"),
    boundary: evidence("test/whatsapp.test.ts", "specific commerce requests are not mistaken for general capability questions"),
  },
  {
    id: "B02", role: "buyer", group: "buyer-discovery", capability: "Product and category discovery",
    requiredAssertion: "Only grounded published, active, in-stock catalogue results are exposed and missing input fails safely.",
    primary: evidence("test/commerce-conversation-public-reads.test.ts", "public Commerce reads keep exact catalogue facts, dependency order, and delivery blocker"),
    boundary: evidence("test/commerce-conversation-public-reads.test.ts", "public Commerce handlers preserve missing-input and dependency blockers"),
  },
  {
    id: "B03", role: "buyer", group: "buyer-discovery", capability: "Nigerian budget language",
    requiredAssertion: "Nigerian shorthand and Pidgin budget language becomes exact naira bounds without confusing product sizes for prices.",
    primary: evidence("test/commerce-language.test.ts", "Nigerian price ranges normalize common shorthand to naira bounds"),
    boundary: evidence("test/commerce-language.test.ts", "price normalization is safe for product sizes and produces a canonical search phrase"),
  },
  {
    id: "B04", role: "buyer", group: "buyer-discovery", capability: "Typo and ambiguity recovery",
    requiredAssertion: "Obvious spelling errors are corrected while genuinely uncertain corrections ask one targeted question and preserve state.",
    primary: evidence("test/whatsapp.test.ts", "an uncertain product correction asks one targeted question"),
    boundary: evidence("test/whatsapp.test.ts", "low-confidence structured decisions preserve commerce state and ask a targeted clarification"),
  },
  {
    id: "B05", role: "buyer", group: "buyer-discovery", capability: "No-stock and literal follow-up",
    requiredAssertion: "Unavailable products return a truthful no-stock outcome without partial-word substitution or invented clarification.",
    primary: evidence("test/whatsapp.test.ts", "an unavailable branded request never presents a partial-word product as in stock"),
    boundary: evidence("test/whatsapp.test.ts", "grounded response runtime recovers a catalogue tool timeout without a legacy fallback search"),
  },
  {
    id: "B06", role: "buyer", group: "buyer-discovery", capability: "Product detail, inventory, and seller trust",
    requiredAssertion: "The selected offer exposes exact current variant, stock, price, image, and grounded seller trust facts.",
    primary: evidence("test/whatsapp.test.ts", "buyer recommendations keep variant and trust in one list without separate image previews or delivery promises"),
    boundary: evidence("test/whatsapp-flow-contracts.test.ts", "buyer-checkout product imagery fails closed to the Neo placeholder"),
  },
  {
    id: "B07", role: "buyer", group: "buyer-discovery", capability: "Variant and quantity choice",
    requiredAssertion: "Selecting a bounded offer or quantity changes only the cart or session checkpoint and creates no order, payment, or provider effect.",
    primary: evidence("test/whatsapp.test.ts", "buyer recommendation selection never creates an order or payment"),
    boundary: evidence("test/orders.test.ts", "multi-item order creation rolls back every reservation when one cart item is unavailable"),
  },
  {
    id: "B08", role: "buyer", group: "buyer-discovery", capability: "Native catalogue cart",
    requiredAssertion: "A same-shop native cart preserves exact retailer item IDs and quantities and rejects cross-merchant items.",
    primary: evidence("test/orders.test.ts", "persists every same-merchant cart item idempotently and enforces buyer ownership"),
    boundary: evidence("test/orders.test.ts", "rejects cart items that do not belong to the selected merchant"),
  },
  {
    id: "B09", role: "buyer", group: "buyer-discovery", capability: "Saved cart and checkout resume",
    requiredAssertion: "The same verified buyer resumes the exact cart or checkout checkpoint; stale and cross-owner references cannot advance it.",
    primary: evidence("test/conversation-replay.test.ts", "replays verified-buyer saved-cart recovery from exact frozen facts without database or provider access"),
    boundary: evidence("test/whatsapp.test.ts", "bounded cart and order references resume through support and tracking dependencies without bypassing safety gates"),
  },
  {
    id: "B10", role: "buyer", group: "buyer-checkout", capability: "Delivery-address Flow",
    requiredAssertion: "Only a signed, versioned, actor/session-bound address response stages validated delivery details and no order.",
    primary: evidence("test/whatsapp-flow-contracts.test.ts", "delivery-address Flow is registered with an immutable version, schema, token bindings, expiry, and web fallback"),
    boundary: evidence("test/whatsapp-flow-contracts.test.ts", "delivery-address Flow rejects unknown keys, versions, screens, response fields, and missing required fields"),
  },
  {
    id: "B11", role: "buyer", group: "buyer-checkout", capability: "Delivery instructions, window, and location",
    requiredAssertion: "Shared location and instructions bind only to the active signed checkout and remain staged until confirmation.",
    primary: evidence("test/whatsapp.test.ts", "shared WhatsApp location is bound to the signed delivery Flow and persisted with delivery instructions"),
    boundary: evidence("test/whatsapp.test.ts", "WF-00 rejects unknown delivery-address contract input before message or domain persistence"),
  },
  {
    id: "B12", role: "buyer", group: "buyer-checkout", capability: "Delivery quote and re-quote",
    requiredAssertion: "Booking requires the current accepted provider quote; price, stock, cart, fee, or expiry drift invalidates confirmation.",
    primary: evidence("test/shipments.test.ts", "persists a quote and books only after explicit confirmation"),
    boundary: evidence("test/whatsapp.test.ts", "delivery quote changes invalidate confirmation and generate a new summary"),
  },
  {
    id: "B13", role: "buyer", group: "buyer-checkout", capability: "Payment-method Flow",
    requiredAssertion: "Only signed Paystack transfer approval bound to the buyer/session/action/amount/currency is accepted and it makes no provider call.",
    primary: evidence("test/whatsapp-flow-contracts.test.ts", "payment-method Flow accepts only signed Paystack transfer approval"),
    boundary: evidence("test/whatsapp-flow-contracts.test.ts", "buyer-checkout completion contract rejects unsupported methods and injected authority fields"),
  },
  {
    id: "B14", role: "buyer", group: "buyer-checkout", capability: "Confirmed checkout",
    requiredAssertion: "The exact current confirmation reserves inventory and creates one order/payment; replay and changed state cannot duplicate it.",
    primary: evidence("test/whatsapp.test.ts", "native catalogue carts create one confirmed same-shop multi-item order and payment"),
    boundary: evidence("test/whatsapp.test.ts", "a changed buyer-owned cart invalidates its pending checkout before any write"),
  },
  {
    id: "B15", role: "buyer", group: "buyer-checkout", capability: "Paystack transfer instructions",
    requiredAssertion: "Verified temporary account details are delivered inside WhatsApp while provider acceptance remains distinct from payment confirmation.",
    primary: evidence("test/payments.test.ts", "queued transfer initialization sends verified account details inside WhatsApp"),
    boundary: evidence("test/payments.test.ts", "Paystack rejects missing or mismatched amount, currency, reference, status, and order metadata"),
  },
  {
    id: "B16", role: "buyer", group: "buyer-checkout", capability: "Payment receipt evidence",
    requiredAssertion: "Buyer receipt media remains private evidence, is owner-bound, and cannot itself confirm payment.",
    primary: evidence("test/payments.test.ts", "buyers submit payment receipts and admins review them"),
    boundary: evidence("test/phase2-postgres-runtime.test.ts", "private uploads and return cases use the async-only database contract"),
  },
  {
    id: "B17", role: "buyer", group: "buyer-checkout", capability: "Payment callback and confirmation",
    requiredAssertion: "A signed exact-value callback confirms payment/order once and notifies each actor without duplicate effects.",
    primary: evidence("test/whatsapp.test.ts", "confirmed mock payment webhook sends WhatsApp confirmation"),
    boundary: evidence("test/whatsapp.test.ts", "duplicate payment webhook retries missing WhatsApp confirmations"),
  },
  {
    id: "B18", role: "buyer", group: "buyer-post-purchase", capability: "Order history and tracking",
    requiredAssertion: "Tracking resolves only buyer-owned exact or uniquely matched purchases and exposes no cross-buyer facts.",
    primary: evidence("test/whatsapp.test.ts", "buyer can track a purchased item by name entirely in WhatsApp"),
    boundary: evidence("test/whatsapp.test.ts", "order tracking does not reveal order details to a different WhatsApp phone"),
  },
  {
    id: "B19", role: "buyer", group: "buyer-post-purchase", capability: "Cancellation",
    requiredAssertion: "Only an eligible buyer-bound cancellation releases unpaid inventory exactly once; stale state fails closed.",
    primary: evidence("test/whatsapp.test.ts", "buyer cancellation requires the bound command and releases unpaid stock exactly once"),
    boundary: evidence("test/whatsapp.test.ts", "buyer cancellation and refund confirmations fail closed when order or payment state changes"),
  },
  {
    id: "B20", role: "buyer", group: "buyer-post-purchase", capability: "Refund request",
    requiredAssertion: "A bound eligible request holds the order without fabricating a provider refund or changing captured payment.",
    primary: evidence("test/whatsapp.test.ts", "buyer refund confirmation holds the order without changing payment or calling a provider"),
    boundary: evidence("test/orders.test.ts", "refund request records a payout-holding order state without mutating the captured payment"),
  },
  {
    id: "B21", role: "buyer", group: "buyer-post-purchase", capability: "Review",
    requiredAssertion: "Only the buyer of a delivered order can create one bounded rating/review and another actor cannot write it.",
    primary: evidence("test/whatsapp.test.ts", "buyer can leave a verified review after tracking a delivered order"),
    boundary: evidence("test/web.test.ts", "buyer reviews require delivered orders"),
  },
  {
    id: "B22", role: "buyer", group: "buyer-post-purchase", capability: "Group-deal discovery",
    requiredAssertion: "Only active grounded group deals are shown and an unmatched query returns a truthful no-result recovery.",
    primary: evidence("test/whatsapp.test.ts", "buyer can discover an active group deal through WhatsApp"),
    boundary: evidence("test/whatsapp.test.ts", "grounded group-deal search records a plain no-results recovery"),
  },
  {
    id: "B23", role: "buyer", group: "buyer-post-purchase", capability: "Group-deal join and conversion",
    requiredAssertion: "Participation is buyer-bound and idempotent; conversion uses current price/stock/deadline and commits once.",
    primary: evidence("test/buyer-conversation-actions.test.ts", "confirmed group-deal participation is buyer-bound, idempotent, and truthful before and after conversion"),
    boundary: evidence("test/buyer-conversation-actions.test.ts", "group-deal confirmation fails closed on stale price, stock, deadline, and action state"),
  },
  {
    id: "B24", role: "buyer", group: "buyer-retention", capability: "Reorder",
    requiredAssertion: "Every original item is revalidated and an unavailable item requires explicit exclusion; success creates only one active cart.",
    primary: evidence("test/retention.test.ts", "reorder revalidates price and availability and creates only one active cart"),
    boundary: evidence("test/retention.test.ts", "partial reorder requires explicit exclusions and never silently drops an unavailable item"),
  },
  {
    id: "B25", role: "buyer", group: "buyer-retention", capability: "Saved intents and notifications",
    requiredAssertion: "Ownership, consent, activation, quiet hours, deduplication, opt-out, and durable delivery outcomes are enforced.",
    primary: evidence("test/retention.test.ts", "saved intents and alerts enforce ownership, consent, activation, quiet hours, deduplication, and opt-out"),
    boundary: evidence("test/retention.test.ts", "retention alert outcomes follow durable outbox delivery and ambiguity state"),
  },
  {
    id: "B26", role: "buyer", group: "buyer-retention", capability: "Post-purchase operation request",
    requiredAssertion: "The request is order/subject-bound, idempotent, and opens support without mutating a courier.",
    primary: evidence("test/retention.test.ts", "post-purchase operation requests are order-bound, idempotent, multi-subject, and never contact a courier"),
    boundary: evidence("test/retention.test.ts", "flagged WhatsApp retention routes expose attention, post-purchase controls, typed support, and cart-only reorder"),
  },
  {
    id: "B27", role: "buyer", group: "buyer-post-purchase", capability: "Privacy deletion intake",
    requiredAssertion: "A verified buyer creates one durable deletion request and the response never claims fulfilment completion.",
    primary: evidence("test/whatsapp.test.ts", "WhatsApp data deletion is explicitly confirmed, durable, status-trackable, and idempotent"),
    boundary: evidence("test/pending-actions.test.ts", "privacy-deletion confirmation is actor-bound, cancellable, and one-shot"),
  },
  {
    id: "B28", role: "buyer", group: "buyer-post-purchase", capability: "Human support escalation",
    requiredAssertion: "One scoped case preserves its checkpoint and transcript; only the appropriate admin can release mandatory holds.",
    primary: evidence("test/support.test.ts", "support cases pause automation, preserve a resume checkpoint, enforce ownership, and resume explicitly"),
    boundary: evidence("test/support.test.ts", "support automation scope escalates safely without blocking unrelated work"),
  },
  {
    id: "B29", role: "buyer", group: "buyer-post-purchase", capability: "Buyer goal and reference lifecycle",
    requiredAssertion: "Only bounded current-session references resume; stale ordinals and interruption cannot bypass domain authority.",
    primary: evidence("test/whatsapp.test.ts", "bounded product references resume a suspended buyer goal without leaking the interrupted seller flow"),
    boundary: evidence("test/whatsapp.test.ts", "buyer goal abandonment waits for the bound checkout cancellation and preserves domain records"),
  },
  {
    id: "B30", role: "buyer", group: "buyer-post-purchase", capability: "Buyer web fallback",
    requiredAssertion: "Web checkout, tracking, dispute, review, and upload reuse the same buyer ownership and domain records.",
    primary: evidence("test/phase3.e2e.test.ts", "Phase 3 buyer web fallback flow opens product, checks out, tracks, and raises dispute"),
    boundary: evidence("test/web.test.ts", "dispute submit blocks a phone number that does not own the order"),
  },
  {
    id: "S01", role: "seller", group: "seller-onboarding-catalogue", capability: "Registration and workspace creation",
    requiredAssertion: "A verified phone creates or resumes one owner-bound merchant/store idempotently and never grants verification.",
    primary: evidence("test/seller-conversation-actions.test.ts", "seller registration creates one owner-bound workspace, resumes idempotently, and never verifies it"),
    boundary: evidence("test/seller-conversation-actions.test.ts", "seller registration rejects canonical-phone drift and rolls merchant creation back with store failure"),
  },
  {
    id: "S02", role: "seller", group: "seller-onboarding-catalogue", capability: "Workspace status and resume",
    requiredAssertion: "The seller reads only the current owned workspace and resumes without silent creation or mutation.",
    primary: evidence("test/whatsapp.test.ts", "seller workspace status revalidates ownership without creating or mutating commerce records"),
    boundary: evidence("test/conversation-replay.test.ts", "candidate runtime replays authenticated seller workspace status without database, provider, or verification writes"),
  },
  {
    id: "S03", role: "seller", group: "seller-onboarding-catalogue", capability: "Seller identity Flow",
    requiredAssertion: "The signed Flow requires consent and exact seller/session/merchant binding, never asks for BVN, and purges terminal identity inputs.",
    primary: evidence("test/nin-verification.test.ts", "signed seller NIN Flow verifies legal name and WhatsApp phone, then immediately purges identity inputs"),
    boundary: evidence("test/nin-verification.test.ts", "NIN result must match the seller WhatsApp phone and rejected inputs are purged"),
  },
  {
    id: "S04", role: "seller", group: "seller-onboarding-catalogue", capability: "Product draft",
    requiredAssertion: "Product text/media produces one durable owner-bound checkpoint and never publishes implicitly.",
    primary: evidence("test/whatsapp.test.ts", "seller product drafts resume from durable typed checkpoints without publishing implicitly"),
    boundary: evidence("test/whatsapp.test.ts", "seller product photos are privately stored, explicitly chosen, removable, and published once"),
  },
  {
    id: "S05", role: "seller", group: "seller-onboarding-catalogue", capability: "Product publication and inventory",
    requiredAssertion: "Only the exact current confirmation commits product, variant, inventory, audit, and receipt once.",
    primary: evidence("test/seller-conversation-actions.test.ts", "seller product publication commits product, variant, inventory, publication, and receipt once"),
    boundary: evidence("test/seller-conversation-actions.test.ts", "seller product publication rejects wrong ownership, stale checkpoints, invalid media, and rolls back partial creation"),
  },
  {
    id: "S06", role: "seller", group: "seller-onboarding-catalogue", capability: "Catalogue list and draft resume",
    requiredAssertion: "Catalogue/draft reads are owner-scoped, empty-safe, mutation-free, and reject stale or denied targets.",
    primary: evidence("test/whatsapp.test.ts", "AQ6 seller catalogue reads are owner-scoped, grounded, empty-aware, denied safely, and mutation-free"),
    boundary: evidence("test/conversation-replay.test.ts", "candidate runtime replays seller catalogue and exact product draft reads without database, provider, or catalogue writes"),
  },
  {
    id: "S07", role: "seller", group: "seller-operations", capability: "Order attention, list, and detail",
    requiredAssertion: "Only merchant-owned current order facts are shown and reads create no action or commerce write.",
    primary: evidence("test/whatsapp.test.ts", "AQ6 seller order reads are merchant-scoped, grounded, resumable, and action-free"),
    boundary: evidence("test/commerce-conversation-seller-reads.test.ts", "every registered seller read fails closed before Commerce data access without an actor"),
  },
  {
    id: "S08", role: "seller", group: "seller-operations", capability: "Confirm stock",
    requiredAssertion: "The owner-bound paid order advances one legal transition under the current checkpoint and duplicate confirmation is inert.",
    primary: evidence("test/seller-conversation-actions.test.ts", "seller fulfilment actions advance one paid merchant-owned state at a time and queue dispatch idempotently"),
    boundary: evidence("test/web.test.ts", "seller orders page requires detail review before fulfilment actions"),
  },
  {
    id: "S09", role: "seller", group: "seller-operations", capability: "Mark preparing",
    requiredAssertion: "Preparing follows confirmed stock in the ordered state machine; stale, duplicate, or cross-merchant action is rejected.",
    primary: evidence("test/seller-conversation-actions.test.ts", "seller fulfilment actions advance one paid merchant-owned state at a time and queue dispatch idempotently"),
    boundary: evidence("test/whatsapp.test.ts", "seller can process paid orders through WhatsApp guided actions"),
  },
  {
    id: "S10", role: "seller", group: "seller-operations", capability: "Mark ready",
    requiredAssertion: "Ready follows preparing exactly once and does not contact a courier before explicit dispatch.",
    primary: evidence("test/seller-conversation-actions.test.ts", "seller fulfilment actions advance one paid merchant-owned state at a time and queue dispatch idempotently"),
    boundary: evidence("test/shipments.test.ts", "does not create a shipment for an unpaid order"),
  },
  {
    id: "S11", role: "seller", group: "seller-operations", capability: "Request dispatch",
    requiredAssertion: "Only the accepted current quote queues one courier command with a stable key and no inline provider call.",
    primary: evidence("test/shipments.test.ts", "queued courier booking is stable per accepted quote and makes no inline provider call"),
    boundary: evidence("test/shipments.test.ts", "expired shipment quote cannot book"),
  },
  {
    id: "S12", role: "seller", group: "seller-operations", capability: "Confirm dispatch",
    requiredAssertion: "Provider-backed dispatch evidence synchronizes shipment, order, and inventory once; duplicate callbacks are inert.",
    primary: evidence("test/shipments.test.ts", "tracking webhook updates shipment and order state"),
    boundary: evidence("test/shipments.test.ts", "duplicate tracking webhooks do not duplicate side effects"),
  },
  {
    id: "S13", role: "seller", group: "seller-operations", capability: "Complete order",
    requiredAssertion: "Only the eligible final fulfilment transition records completion and resulting payout/review facts once.",
    primary: evidence("test/phase1.e2e.test.ts", "Phase 1 backend flow completes buyer order through payment, shipment, tracking, and completion"),
    boundary: evidence("test/shipments.test.ts", "unknown provider tracking status is recorded and audited without mutating state"),
  },
  {
    id: "S14", role: "seller", group: "seller-money-customers", capability: "Payout summary",
    requiredAssertion: "The seller sees only grounded merchant-ledger totals and readiness without any claim that money moved.",
    primary: evidence("test/whatsapp.test.ts", "seller can check payout ledger through WhatsApp"),
    boundary: evidence("test/conversation-response.test.ts", "grounded seller payout composer validates persisted totals and discloses no denied facts"),
  },
  {
    id: "S15", role: "seller", group: "seller-money-customers", capability: "Payout account and identity handoff",
    requiredAssertion: "Protected verification requires current ownership/consent and exposes no full account or identity secrets.",
    primary: evidence("test/seller-conversation-actions.test.ts", "protected verification handoff requires current ownership and consent, exposes no secrets, and replays without effects"),
    boundary: evidence("test/payout-verification.test.ts", "provider mismatch fails closed and duplicate provider recipients cannot cross payout owners"),
  },
  {
    id: "S16", role: "seller", group: "seller-money-customers", capability: "Payout transfer and reconciliation",
    requiredAssertion: "One queued transfer remains reconciling after provider acceptance and reaches paid only from terminal evidence.",
    primary: evidence("test/payout-execution.test.ts", "provider acceptance alone leaves a payout reconciling with no paid journal"),
    boundary: evidence("test/payout-execution.test.ts", "preserves an ambiguous timeout for reconciliation and later succeeds with the same stable key"),
  },
  {
    id: "S17", role: "seller", group: "seller-money-customers", capability: "Customer list and detail",
    requiredAssertion: "Customer facts derive from merchant-owned orders, remain merchant-scoped, and create no buyer session.",
    primary: evidence("test/whatsapp.test.ts", "AQ6 seller customer reads are merchant-scoped, grounded, empty-safe, and do not create buyer sessions or follow-ups"),
    boundary: evidence("test/conversation-response.test.ts", "grounded seller customer composer binds list/detail facts and redacts denied reads"),
  },
  {
    id: "S18", role: "seller", group: "seller-money-customers", capability: "Customer follow-up",
    requiredAssertion: "Only the approved current merchant/customer/template confirmation queues one delivery and replay is inert.",
    primary: evidence("test/seller-conversation-actions.test.ts", "seller follow-up queues one approved merchant-owned template without buyer sessions and frozen replay is inert"),
    boundary: evidence("test/web.test.ts", "seller customer follow-up queues Meta delivery without a direct provider call"),
  },
  {
    id: "S19", role: "seller", group: "seller-money-customers", capability: "Seller goal and reference lifecycle",
    requiredAssertion: "Only the exact owned checkpoint resumes through interruption/support and no action executes implicitly.",
    primary: evidence("test/whatsapp.test.ts", "seller order and customer goals resume safely and close without accidental actions"),
    boundary: evidence("test/whatsapp.test.ts", "seller verification and payout checkpoints resume read-only through support and ownership boundaries"),
  },
  {
    id: "S20", role: "seller", group: "seller-money-customers", capability: "Seller web workspace",
    requiredAssertion: "The protected dashboard uses the same merchant ownership and domain contracts for catalogue, orders, payouts, and customers.",
    primary: evidence("test/phase4.e2e.test.ts", "Phase 4 seller dashboard flow creates product, processes order, views payout, and sends follow-up"),
    boundary: evidence("test/security.test.ts", "seller sessions cannot access another merchant's order, catalogue, or customers"),
  },
  {
    id: "X01", role: "system", group: "provider-admin", capability: "Invalid, duplicate, and late WhatsApp events",
    requiredAssertion: "Invalid signatures fail before persistence; duplicate/out-of-order IDs preserve exactly-once receipt and recency.",
    primary: evidence("test/whatsapp.test.ts", "invalid WhatsApp webhook signature is rejected before persistence"),
    boundary: evidence("test/whatsapp.test.ts", "duplicate inbound WhatsApp webhook does not duplicate messages"),
  },
  {
    id: "X02", role: "system", group: "provider-admin", capability: "Outbound delivery failure, retry, and supersession",
    requiredAssertion: "Transient and ambiguous outcomes retry or reconcile with leases while obsolete replies are suppressed and consequential ordering is preserved.",
    primary: evidence("test/durable-queue.test.ts", "transient failures back off while ambiguous provider outcomes require reconciliation"),
    boundary: evidence("test/durable-queue.test.ts", "a dead-lettered WhatsApp send does not freeze later replies while consequential commands stay ordered"),
  },
  {
    id: "X03", role: "system", group: "provider-admin", capability: "Payment and refund callback verification",
    requiredAssertion: "Signature, amount, currency, order, event identity, and immutable financial state control callback convergence.",
    primary: evidence("test/payments.test.ts", "Paystack webhook verifies the raw-body signature before confirming payment"),
    boundary: evidence("test/payments.test.ts", "duplicate mock webhooks do not duplicate side effects"),
  },
  {
    id: "X04", role: "system", group: "provider-admin", capability: "Quote, booking, and tracking callbacks",
    requiredAssertion: "Quote acceptance precedes booking and authenticated provider callbacks synchronize legal shipment/order state once.",
    primary: evidence("test/shipments.test.ts", "Sendbox provider quotes, books, authenticates callbacks, and normalizes tracking"),
    boundary: evidence("test/web.test.ts", "Sendbox callback verifies its callback token and processes duplicate tracking events once"),
  },
  {
    id: "X05", role: "system", group: "provider-admin", capability: "Payout callback and polling reconciliation",
    requiredAssertion: "Signed terminal evidence controls payout state while duplicate, late, conflicting, and unmatched events remain safe.",
    primary: evidence("test/payout-execution.test.ts", "durably receives signed payout callbacks and converges duplicate, late, conflicting, and unmatched events"),
    boundary: evidence("test/payout-execution.test.ts", "requires operations evidence for manual resolution and records immutable provider balances"),
  },
  {
    id: "X06", role: "system", group: "provider-admin", capability: "Identity provider outcomes",
    requiredAssertion: "Legal name and registered-phone matching is mandatory; mismatch/failure purges terminal identity inputs.",
    primary: evidence("test/nin-verification.test.ts", "signed seller NIN Flow verifies legal name and WhatsApp phone, then immediately purges identity inputs"),
    boundary: evidence("test/nin-verification.test.ts", "disabled NIN provider fails closed without contacting a provider"),
  },
  {
    id: "X07", role: "system", group: "provider-admin", capability: "Private uploads",
    requiredAssertion: "Content validation, private storage, ownership, rollback, cleanup, and protected retrieval prevent public evidence exposure.",
    primary: evidence("test/phase2-postgres-runtime.test.ts", "private uploads and return cases use the async-only database contract"),
    boundary: evidence("test/web.test.ts", "dispute submit validates private evidence uploads before storing a case"),
  },
  {
    id: "X08", role: "system", group: "provider-admin", capability: "Disputes and admin review",
    requiredAssertion: "Protected admin decisions apply only legal transitions, evidence, notes, audit, notifications, and payout holds.",
    primary: evidence("test/phase5.e2e.test.ts", "Phase 5 operations flow verifies, reconciles, resolves disputes, and gates payouts"),
    boundary: evidence("test/web.test.ts", "admin dispute centre rejects unauthenticated decisions"),
  },
  {
    id: "X09", role: "system", group: "provider-admin", capability: "Privacy admin completion",
    requiredAssertion: "Admin evaluation is audited and cannot claim terminal completion while any deletion/anonymisation postcondition is unproved.",
    primary: evidence("test/phase2-postgres-runtime.test.ts", "privacy request intake and admin review use the async-only database contract"),
    boundary: evidence("test/web.test.ts", "ops admins review privacy requests with CSRF and an audit trail"),
  },
  {
    id: "X10", role: "system", group: "provider-admin", capability: "Offline replay and quality",
    requiredAssertion: "Approved redacted traces replay with zero reads/writes/providers and identify the first changed layer.",
    primary: evidence("test/conversation-replay.test.ts", "persists an immutable redacted replay envelope and validates it offline without writes or providers"),
    boundary: evidence("test/conversation-replay.test.ts", "offline diff reports the first changed replay layer"),
  },
  {
    id: "X11", role: "system", group: "provider-admin", capability: "Cross-actor isolation",
    requiredAssertion: "A different buyer, seller, session, or merchant cannot read private facts or execute an owned action.",
    primary: evidence("test/security.test.ts", "seller sessions cannot access another merchant's order, catalogue, or customers"),
    boundary: evidence("test/whatsapp.test.ts", "order tracking does not reveal order details to a different WhatsApp phone"),
  },
  {
    id: "X12", role: "system", group: "provider-admin", capability: "Kill switches and provider certification",
    requiredAssertion: "Disabled or uncertified exact targets fail closed without consuming actions; callbacks, reads, and cleanup remain available.",
    primary: evidence("test/provider-certification.test.ts", "certified wrappers block new side effects while leaving callbacks, reads, and cleanup available"),
    boundary: evidence("test/provider-certification.test.ts", "fails closed for missing, failed, expired, rotated, callback-changed, and revoked evidence"),
  },
];

export const personaScenarioRegistry: readonly PersonaScenario[] = definitions.map(createScenario);

export function expectedPersonaIds(): string[] {
  return [
    ...range("B", 1, 30),
    ...range("S", 1, 20),
    ...range("X", 1, 12),
  ];
}

export function validatePersonaScenarioRegistry(
  scenarios: readonly PersonaScenario[],
  options: { matrixIds?: ReadonlySet<string>; checkEvidenceFiles?: boolean; cwd?: string } = {},
): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  const runFunctions = new Set<PersonaScenario["run"]>();
  const runNames = new Set<string>();
  const expected = new Set(expectedPersonaIds());
  const matrix = options.matrixIds ?? expected;
  const root = options.cwd ?? process.cwd();

  for (const scenario of scenarios) {
    const prefix = scenario.id.slice(0, 1);
    const expectedRole: PersonaRole | undefined = prefix === "B" ? "buyer" : prefix === "S" ? "seller" : prefix === "X" ? "system" : undefined;
    if (scenario.schemaVersion !== PERSONA_SCENARIO_SCHEMA_VERSION) errors.push(`${scenario.id}: unsupported schema version`);
    if (!expected.has(scenario.id)) errors.push(`${scenario.id}: unknown scenario ID`);
    if (ids.has(scenario.id)) errors.push(`${scenario.id}: duplicate scenario ID`);
    ids.add(scenario.id);
    if (runFunctions.has(scenario.run)) errors.push(`${scenario.id}: run function must be unique per scenario`);
    runFunctions.add(scenario.run);
    if (runNames.has(scenario.run.name) || scenario.run.name !== `runPersona${scenario.id}`) {
      errors.push(`${scenario.id}: run function must have the unique stable name runPersona${scenario.id}`);
    }
    runNames.add(scenario.run.name);
    if (!expectedRole || scenario.role !== expectedRole) errors.push(`${scenario.id}: role does not match ID prefix`);
    if (!PERSONA_ROLES.includes(scenario.role)) errors.push(`${scenario.id}: unsupported role`);
    if (!PERSONA_GROUPS.includes(scenario.group)) errors.push(`${scenario.id}: unsupported group`);
    if (!scenario.capability.trim()) errors.push(`${scenario.id}: capability is required`);
    validateContract(errors, scenario.id, "state", scenario.contracts.state);
    validateContract(errors, scenario.id, "effects", scenario.contracts.effects);
    validateContract(errors, scenario.id, "surface", scenario.contracts.surface);
    validateContract(errors, scenario.id, "provider", scenario.contracts.provider);
    if (!Number.isInteger(scenario.contracts.effects.maximumUnexpectedWrites) || scenario.contracts.effects.maximumUnexpectedWrites < 0) {
      errors.push(`${scenario.id}: effects maximumUnexpectedWrites must be a non-negative integer`);
    }
    if (!Number.isInteger(scenario.contracts.provider.maximumUnexpectedCalls) || scenario.contracts.provider.maximumUnexpectedCalls < 0) {
      errors.push(`${scenario.id}: provider maximumUnexpectedCalls must be a non-negative integer`);
    }
    for (const variant of PERSONA_FAILURE_VARIANTS) {
      const contract = scenario.contracts.failures[variant];
      if (!contract) errors.push(`${scenario.id}: missing ${variant} failure contract`);
      else validateContract(errors, scenario.id, variant, contract);
    }
    for (const slot of PERSONA_EVIDENCE_SLOTS) {
      validateEvidence(errors, scenario.id, slot, scenario.evidence[slot], options.checkEvidenceFiles === true, root);
    }
  }

  for (const id of expected) if (!ids.has(id)) errors.push(`${id}: missing executable scenario`);
  for (const id of matrix) if (!ids.has(id)) errors.push(`${id}: matrix ID has no executable scenario`);
  for (const id of ids) if (!matrix.has(id)) errors.push(`${id}: executable scenario is absent from matrix`);
  return [...new Set(errors)];
}

function createScenario(definition: ScenarioDefinition): PersonaScenario {
  const scenarioWithoutRun: Omit<PersonaScenario, "run"> = {
    schemaVersion: PERSONA_SCENARIO_SCHEMA_VERSION,
    id: definition.id,
    role: definition.role,
    group: definition.group,
    capability: definition.capability,
    contracts: {
      state: { expectation: definition.requiredAssertion, evidence: "primary" },
      effects: {
        expectation: `${definition.id} permits only the domain writes asserted by its focused evidence and rejects every unasserted write.`,
        evidence: "primary",
        maximumUnexpectedWrites: 0,
      },
      surface: {
        expectation: `${definition.id} exposes only the capability's asserted user-visible or protected operations surface.`,
        evidence: "primary",
      },
      provider: {
        expectation: `${definition.id} makes only the focused evidence's asserted provider calls and treats ambiguous outcomes as non-terminal.`,
        evidence: "providerFailure",
        maximumUnexpectedCalls: 0,
      },
      failures: {
        duplicateReplay: {
          expectation: `${definition.id} duplicate or replay input converges without an additional consequential effect.`,
          evidence: "duplicateReplay",
        },
        deniedOwnership: {
          expectation: `${definition.id} rejects a different actor, session, buyer, seller, or merchant before private facts or writes.`,
          evidence: "deniedOwnership",
        },
        staleState: {
          expectation: `${definition.id} rejects stale state, reference, version, digest, or confirmation and preserves the authoritative record.`,
          evidence: "staleState",
        },
        providerFailure: {
          expectation: `${definition.id} exposes a safe retry, reconciliation, fallback, or truthful blocked outcome when its provider is unavailable or ambiguous.`,
          evidence: "providerFailure",
        },
      },
    },
    evidence: {
      primary: definition.primary,
      boundary: definition.boundary ?? definition.primary,
      duplicateReplay: evidence(
        "test/durable-queue.test.ts",
        "worker restart reuses the stable outbox key so the provider can deduplicate the command",
      ),
      deniedOwnership: definition.role === "seller"
        ? evidence("test/security.test.ts", "seller sessions cannot access another merchant's order, catalogue, or customers")
        : evidence("test/whatsapp.test.ts", "order tracking does not reveal order details to a different WhatsApp phone"),
      staleState: definition.boundary ?? definition.primary,
      providerFailure: evidence(
        "test/durable-queue.test.ts",
        "transient failures back off while ambiguous provider outcomes require reconciliation",
      ),
    },
  };
  const run = async (context: Parameters<PersonaScenario["run"]>[0]) =>
    await executePersonaScenario(scenarioWithoutRun, context);
  Object.defineProperty(run, "name", { value: `runPersona${definition.id}` });
  return { ...scenarioWithoutRun, run };
}

function validateContract(
  errors: string[],
  id: string,
  family: string,
  contract: { expectation: string; evidence: string },
): void {
  if (!contract.expectation.trim()) errors.push(`${id}: ${family} expectation is required`);
  if (!PERSONA_EVIDENCE_SLOTS.includes(contract.evidence as (typeof PERSONA_EVIDENCE_SLOTS)[number])) {
    errors.push(`${id}: ${family} references an unsupported evidence slot`);
  }
}

function validateEvidence(
  errors: string[],
  id: string,
  kind: string,
  reference: PersonaEvidenceReference,
  checkFiles: boolean,
  cwd: string,
): void {
  if (!reference.file.trim() || !reference.testName.trim()) {
    errors.push(`${id}: ${kind} evidence requires an exact file and test name`);
    return;
  }
  if (!reference.file.startsWith("test/") || !reference.file.endsWith(".test.ts")) {
    errors.push(`${id}: ${kind} evidence must be a focused test file`);
  }
  if (!checkFiles) return;
  const absolute = resolve(cwd, reference.file);
  if (!existsSync(absolute)) {
    errors.push(`${id}: ${kind} evidence file is missing: ${reference.file}`);
    return;
  }
  const source = readFileSync(absolute, "utf8");
  if (!source.includes(`test("${reference.testName}"`)) {
    errors.push(`${id}: ${kind} exact test is missing: ${reference.file} :: ${reference.testName}`);
  }
}

function range(prefix: "B" | "S" | "X", start: number, end: number): string[] {
  return Array.from({ length: end - start + 1 }, (_, index) =>
    `${prefix}${String(start + index).padStart(2, "0")}`);
}
