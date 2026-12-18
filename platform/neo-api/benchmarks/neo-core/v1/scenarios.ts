import { creationInjection, editCases } from "./planner-cases";

const creation = "test/neo-core-application-creation.test.ts";
const evaluation = "test/neo-core-planner-eval.test.ts";
const runtime = "test/neo-core-programme-runtime.test.ts";
const refusals = "ambiguous, invented, unsupported and invalid plans leave a safe retry";
const travel = "group travel reuses tenant-scoped booking records, documents, instalments, reminders and approval";

export const neoCoreScenarios = [
  { id: "football", tests: [
    ["test/neo-core-football-competition.test.ts", "Abuja football registration, mock collection, organiser decisions and PostgreSQL recovery"],
  ] },
  { id: "academy", tests: [
    ["test/neo-core-training-academy.test.ts", "academy enrolment, verified tuition, reminders and student ID survive process restart alongside football"],
    ["test/neo-core-training-academy.test.ts", "published numbering shares a sequence across concurrent intakes and reserves rejected and corrected IDs"],
  ] },
  { id: "education-documents", tests: [
    ["test/neo-core-education-consultant.test.ts", "education consultant intake resumes uploads, routes review, and exports the accepted checklist"],
  ] },
  { id: "group-travel", tests: [["test/neo-core-group-travel.test.ts", travel]] },
  { id: "capacity-race", tests: [
    [runtime, "concurrent submissions cannot exceed capacity and cross-workspace access fails closed"],
    [runtime, "football invariants derive from records and team 33 is rejected for capacity"],
  ] },
  { id: "payment-callback", tests: [
    ["test/neo-core-public-payment.test.ts", "bound public checkout verifies payment evidence and denies invalid actions on the real HTTP route"],
    ["test/neo-core-programme-payment-intents.test.ts", "reservations bind signed checkout, refund and reconciliation to their exact instalment and transaction"],
  ] },
  { id: "restart-replay", tests: [
    [runtime, "programme survives reconnection and every transition is audited"],
    ["test/durable-queue.test.ts", "durable inbox deduplicates receipt, leases once, and recovers an expired claim"],
    ["test/durable-queue.test.ts", "worker restart reuses the stable outbox key so the provider can deduplicate the command"],
  ] },
  { id: "permission-denial", tests: [
    [runtime, "submission.review / submission.approve / programme.manage / payment.manage are enforced per permission"],
    ["test/neo-core-application-editing.test.ts", "seller edit route protects confirmation, keeps old submissions, and reports without publication"],
  ] },
  { id: "tenant-denial", tests: [
    ["test/neo-core-tenant-isolation.test.ts", "tenant context requires an active workspace and the required permission"],
    ["test/neo-core-tenant-isolation.test.ts", "tenant-scoped outbox, notification and payment guards stamp context and reject spoofing before writes"],
    ["test/neo-core-group-travel.test.ts", travel],
  ] },
  { id: "creation-valid", tests: [
    [creation, "mock football, academy and group travel previews are deterministic and write nothing"],
    [creation, "confirmation binds the exact workspace, actor, session and definition, and publication happens once"],
  ] },
  { id: "creation-missing-invalid-unsupported", tests: [[creation, refusals]] },
  ...[creationInjection, ...editCases].map(({ id }) => ({ id, tests: [[evaluation, id]] as const })),
  { id: "commerce-regression", tests: [
    ["test/assistant-quality-benchmark.test.ts", "AQ3 transcript fixtures completely describe every benchmark turn"],
    ["test/assistant-quality-benchmark.test.ts", "AQ3 benchmark runs policy and grounded composition through the flagged runtime without writes or provider calls"],
    ["test/conversation-replay.test.ts", "persists an immutable redacted replay envelope and validates it offline without writes or providers"],
  ] },
  { id: "homes-regression", tests: [
    ["../../whatsapp/neo-homes/test/homes-conversation.test.ts", "Homes entry gives seekers, movers, and agents one plain-language starting point"],
    ["../../whatsapp/neo-homes/test/homes-conversation.test.ts", "MV-03 WhatsApp supply resumes one private draft and publishes only the reviewed version"],
    ["../../whatsapp/neo-homes/test/homes-conversation.test.ts", "MV-03 private media retries are idempotent and never bind across owners"],
  ] },
] as const;
