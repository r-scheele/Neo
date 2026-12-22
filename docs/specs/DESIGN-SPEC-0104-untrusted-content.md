# DESIGN-SPEC-0104: Untrusted content and outbound disclosure

Part of #104 · spec-implement · high risk. Inventory at programme base `6f107a58`. Keep the existing identity, confirmation, audit and PostgreSQL outbox. No schema, dependency or provider changes.

## Decisions

1. Add `wrapUntrustedData(source, text)` alongside context compaction. It returns a server-selected source, fixed untrusted label, bounded UTF-8 content and truncation flag. Put external text and provider results only in user/data content. Signing a webhook authenticates its sender, not its text. The envelope carries provenance for review and tests. It grants zero authority.
2. Project each model call from a positive field list. Use compact context codes, scoped opaque references, finite quantities and task-specific public facts. Never serialize sessions, auth state, URLs with credentials, inbound metadata, provider errors or tool results wholesale. Keep secrets, tokens, NIN/BVN, private coordinates and other people's contacts out. Until a source has a field projection, exclude it or use a deterministic route. A field allow-list cannot establish the contents of free text. The greeting path sends only a recognized salutation and derived time/workflow flags.
3. The planner may select an opaque choice from the current turn's server-owned map. Execution uses the server's tenant, participant, recipient, validated arguments and tool definition. #94 must scope dependency expansion too. Stage writes and consume an existing, current, actor/subject/action/digest-bound approval at execution. Model claims, provider text and guessed IDs cannot create approval. #102 checks spend at the write boundary. #103 binds the verified payment recipient to that approval.
4. Outbound commands use server templates and typed fields resolved from their owning records. The sending service supplies the real tenant, recipient and purpose; each field carries its owner's tenant and participant. Allow an owner's own data for the owner-reply purpose. For cross-party Homes introductions, allow the contact phone only when an unrevoked introduction authorizes the exact pair and purpose. Contacts resolve again at dispatch under the existing erasure locks. Private coordinates and addresses do not inherit contact consent. Model output cannot supply free-form outbound content, field values, links, destinations or render parameters. This form rejects raw content regardless of digit script, spacing or words. Legacy free-text sends remain outside this guarantee.

## Current paths

| Path | Coverage and owner |
| --- | --- |
| Commerce planner via `commerce-conversation` → `whatsapp-provider`: inbound text, interactive/caption/filename body, media URL, session and remembered content | Left to #94 at prompt assembly. Verified Meta parser does not pass `profile.name`; #94 must envelope it if added. Audio currently carries an event, with transcription ingestion owned by #97/#516. |
| Commerce greeting, conversational reply writer and reply checker | Greeting projection and envelope here. Protected writer/checker file, its history and draft reply remain with #94. |
| Product/merchant content: catalogue draft caption and media are handled by the mock catalogue parser; external catalogue records and seller replies can reappear as downstream text | #94 owns the legacy model context seam. #330/#368 own vendor reply intake; #513 owns forwarded content. Source classes are covered by the synthetic contract test here. |
| Homes forwarded listings, media and location in `homes-conversation` | Deterministic on this base. #94 applies prompt projection on migration; #513/#516 own forwarded text/OCR/transcripts. |
| Offline Commerce grading `conversation-review` (redacted conversation, facts and decision traces); programme application creation `neo-application-creation` (description, answers, history/choices); `programme-insights` (already-projected aggregate IDs/kinds/counts) | Separate model callers. #94 owns the grading adapter handoff, #150/#151 creation/editing, #165 insights. Keep their domain validators; require per-caller projection before adopting this contract. |
| Commerce conversation replies/media/Flows and fallbacks, payment and tracking replies in `provider-runtime`, retention and seller notifications | #94 owns planner replies, including inline send mode and both primary and fallback payloads. #499 owns queue seam. #158 owns notification/template convergence. |
| Homes conversation replies and match, cost, media, consent and introduction jobs; Homes mobile auth and push | Mutual introduction enqueue/dispatch here. Other deterministic Homes replies/alerts remain with #94/#158; mobile verification/push retain their own identity and subscription checks (#88/#158). |
| Registration and application messaging, scheduled reports/nudges/bookings, procedures and browser runtime | Existing deterministic workspace grants. #158 owns messaging, #159 schedules/bookings, #291 tool manifests/results and #499 provider capability dispatch. |
| Payment, payout, refund, identity verification, fulfilment/logistics, catalogue and provider upload/canary traffic | Separate typed provider calls, with #102/#103 for financial authority and #499 for provider capability dispatch. #87 owns WhatsApp transport. Local lab paths and provider certification remain with #499. |

## Failure and integration

- Unknown choices and denied disclosures return fixed replies and audit finite reason codes against a server event ID. Never include rejected content, values, model IDs or provider errors. No proposed action or message is written. Audit failure still prevents enqueue; normal infrastructure handling can retry.
- #94 connects three seams: project context just before each model request; resolve the model's choice before any dependency/tool execution and run existing deterministic authorizers; render and enqueue only approved outputs, from server-owned data, including attachments and fallback actions. #99 owns the full WhatsApp Scenario J test. Run the same gates at the deferred path and on replay when consent can change.
- #499 needs a purpose-specific guard call with the transaction immediately before the existing enqueue call, after resolving the recipient and before any command or idempotency lookup. Keep this at the typed enqueue caller so queue storage stays generic. #499's dispatcher must preserve the recipient and repeat revocable checks before delivery. Legacy queue jobs remain compatible.

## Acceptance and build plan

| Check | Proves |
| --- | --- |
| `security-prompt-injection.test.ts` / provenance and greeting projection | Seven sources, bounded multibyte text, new private fields and sensitive values omitted from the actual greeting payload. |
| Same file / hostile choice and disclosure | Scoped choice, no domain changes or rejected outbox rows, generic reply and value-free audit on PostgreSQL 17. Synthetic future seam, plus live Homes enqueue in matching tests. |
| Same file and `homes-matching.test.ts` / owner, mutual consent and replay | Owner data allowed, exact pair/purpose checked, revoked consent suppressed, concurrent enqueue idempotent. Removing each guard makes its named check fail. |
| `npm run typecheck`, `npm run docs:check`, programme CI | Compile, documentation and existing test discovery. Independent review before integration. |

1. Implement the envelope, greeting projection, scoped choice and outbound disclosure guard. Apply the egress check to the existing Homes introduction enqueue and preserve its send-time checks. Verify with synthetic data in PostgreSQL 17 on port 5549.
2. #94 and #499 connect the deferred seams above. Run #99 through the real channel path before marking #104 closed. Revert the implementation commit to roll back, with no schema rollback.
