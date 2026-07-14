# Neo Engineering Handoff

This file contains the durable rules and current state needed to continue work safely. Keep it concise and update it whenever the architecture, provider boundaries, schema strategy, verification gates, or product scope changes.

## Read first

1. `README.md`
2. `docs/NEO_SPEC.md`
3. `docs/ARCHITECTURE.md`
4. `docs/audits/neo-conversational-commerce-architecture-audit.md`
5. `docs/NEO_OUTCOME_MESSAGING.md` when changing public claims
6. `docs/DEPLOY_COOLIFY.md` when changing deployment behavior

Use the repository and tests as the source of truth. Work on the highest-priority incomplete audit finding that can be delivered as one coherent slice, verify it, then record the next slice.

## Current state

- The commerce, WhatsApp, payment, delivery, dashboard, admin, review, dispute, privacy-intake, and private-upload foundations are implemented.
- Phase 7.2 security and production-readiness work is active.
- Runtime persistence is SQLite through `node:sqlite`; production remains single-instance.
- `POSTGRES_DATABASE_URL` and `npm run db:migrate:postgres` migrate the schema only. Runtime services do not yet query Postgres.
- The architecture audit identifies two P0 findings: durable inbox/outbox processing and backend-owned action confirmation.
- Live adapters exist for Meta WhatsApp, OpenAI, Paystack, Flutterwave, Kwik, Sendbox, and MinIO. Credentials and deployed callbacks still require environment-specific verification.
- The public page is `landing.html`; richer buyer, seller, and admin views are server-rendered from `src/web.ts`.

## Architecture rules

- Keep one TypeScript application until operational evidence justifies splitting it.
- Do not add a native mobile application during the MVP.
- Feature code uses domain service modules, not scattered SQL.
- Keep money as integer minor units and inventory changes append-only.
- Deterministic services own validation and durable commerce actions. The model may interpret language and propose constrained state, but it must not bypass service rules.
- Every externally visible state transition must be idempotent and auditable.
- New provider work enters through an adapter boundary. Production must reject test or mock fallbacks.
- Neo never collects raw card details. Payment confirmation comes from signed provider webhooks.
- Neo chat must not collect BVN or NIN. Any future regulated identity flow must be provider-hosted, protected, and consent-based.
- Seller and admin access uses first-party WhatsApp magic links, signed HTTP-only cookies, server sessions, role checks, and ownership checks. Do not add Clerk.
- Buyer order, dispute, and upload access must remain order-scoped and bound to the buyer's WhatsApp identity.
- Use the existing production web patterns directly. There is no separate UI-reference or generated design workspace.
- Do not market partial or planned capabilities as live; validate copy against `docs/NEO_OUTCOME_MESSAGING.md`.

## Provider boundaries

- WhatsApp: Meta Cloud API, signed/idempotent webhooks, native lists/buttons/catalogue when configured.
- AI: OpenAI Responses structured output for intent planning; durable actions stay in the application.
- Payments: Paystack or Flutterwave hosted checkout and signed webhook confirmation.
- Delivery: Kwik or Sendbox quotes, confirmed booking, and signed tracking callbacks. `manual` is the safe disabled production boundary.
- Uploads: local private files in test/local mock mode; MinIO-compatible object storage otherwise.
- Identity: Paystack bank-account name resolution for payout destinations. Regulated seller identity verification remains deferred.

## Local and verification commands

```sh
npm run dev
npm run env:check
npm run db:migrate
npm run db:migrate:postgres
npm run typecheck
npm test
npm audit --omit=dev
```

There is no lint command. Do not claim lint passed.

Live checks such as `npm run ai:smoke:openai`, `npm run ai:eval:openai`, `npm run whatsapp:smoke:meta`, or catalogue synchronization require explicit credentials and may contact providers. Do not run side-effecting live commands as part of the normal test gate.

## Delivery discipline

- Inspect the real code path and existing tests before editing.
- Preserve unrelated local changes.
- Add or update tests for every changed behavior.
- Run focused tests during implementation, then the full quality gate before completion.
- Update `docs/ARCHITECTURE.md` and this file when a decision changes.
- Leave the development server running for inspection unless explicitly asked to stop it.
