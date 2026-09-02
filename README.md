# Neo

![Neo](assets/brand/neo/neo-logo.png)

Neo is the parent brand for distinct, carefully separated products. Neo Commerce is the current WhatsApp-first product for Nigeria. Neo Commerce and Neo Homes can each run an open conversation-testing beta on their own dedicated WhatsApp route while payment, courier, payout, administration, and provider-certification boundaries remain closed.

Buyers use one conversation to find products, compare offers, review a checkout, pay, track an order, and get help. Sellers use the same channel plus a protected workspace to manage their shop, catalogue, orders, customers, and payout status.

The important architectural rule is simple:

> The language model helps Neo understand a person. It never decides what is true and it never authorizes a commerce effect.

Prices, stock, ownership, payments, delivery, refunds, payouts, and user-facing claims come from deterministic backend services and verified provider evidence.

## Brand system

Use the approved assets and one typed source of truth in `src/brand.ts`:

- **Neo** is the parent brand: `/` and shared documentation/legal surfaces.
- **Neo Commerce** is the active commerce product: `/commerce`, Commerce web workspace, Commerce WhatsApp route, and Commerce Flow/template profile.
- **Neo Homes** is a separate, unavailable-by-default product: `/homes`, the Homes Lab scenario, and only a distinct Homes WhatsApp route when its separate number, credential, profile, and qualification evidence exist. When its explicit open-beta flag is enabled, the Homes website links directly to that dedicated WhatsApp route for feedback testing.

The asset paths are stable and deliberate: `assets/brand/neo/`, `assets/brand/commerce/`, and `assets/brand/homes/`. Do not copy a mark between verticals or make a provider/profile change from a code change alone. Run `npm run brand:meta:audit` for a read-only route/profile audit before any Meta work; it reports only non-sensitive route hashes and an explicit action status.

## Start here

Read the [engineering handbook](docs/handbook/README.md) in order. It is the canonical explanation of the current system:

1. [What Neo is](docs/handbook/01-what-neo-is.md)
2. [System architecture](docs/handbook/02-system-architecture.md)
3. [How a message becomes an outcome](docs/handbook/03-message-lifecycle.md)
4. [The conversation engine](docs/handbook/04-conversation-engine.md)
5. [Commerce workflows](docs/handbook/05-commerce-workflows.md)
6. [Reliability, safety, and operations](docs/handbook/06-reliability-safety-operations.md)
7. [How to extend Neo](docs/handbook/07-extending-neo.md)

Use [docs/README.md](docs/README.md) to find journey contracts, runbooks, audits, and historical decision records.

## Run Neo locally

Requirements: Node.js 24, npm, and Docker.

```sh
cp .env.example .env
npm ci
npm run db:start
npm run env:check
npm run db:migrate
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Local development uses PostgreSQL 17 and safe provider doubles by default.

Use the [sanitized environment setup reference](docs/ENVIRONMENT_SETUP.md) to map each provider, credential group, local stub, and affected feature before enabling anything outside the safe defaults.

## Verify a change

```sh
npm run env:check
npm run typecheck
npm run docs:check
npm test
npm run ai:benchmark:baseline
npm audit --omit=dev
git diff --check
```

These are diagnostic checks, not release evidence. A WhatsApp release is eligible for production only after the exact candidate produces both protected artifacts in the [real staging and physical-device end-to-end gate](docs/WHATSAPP_STAGING_E2E.md): backend evidence through a separate Meta test WABA, public HTTPS, deployed workers and real sandbox/test providers, plus buyer/seller/Flow evidence from the official WhatsApp client on an owner-approved USB-connected physical Android. The runner preserves the phone's existing WhatsApp state and never requires a factory reset. Production is never the first test environment.

## Repository map

| Path | Responsibility |
| --- | --- |
| `src/platform/` | Reusable, domain-neutral conversation execution contracts |
| `src/commerce-conversation-*.ts` | Commerce registrations and adapters for Platform Core |
| `src/verticals/homes/` | Isolated, default-off Neo Homes MV-03–MV-07 loop: free supply, consented demand, selective matching, mutual-consent introduction, optional urgency grants, privacy, and qualification |
| `src/whatsapp.ts` | WhatsApp channel integration and conversation facade |
| `src/whatsapp-routing.ts` | Exact Meta business-account and phone-number routing into registered verticals |
| `src/web.ts` | Public and protected server-rendered web surfaces |
| `src/provider-runtime.ts` | Verified callback receipt and durable provider dispatch |
| `src/merchant-system-connectors.ts` | Capability-specific, default-off merchant-system connections, projections, reads, confirmed writes, and reconciliation |
| `src/fisco.ts` | Fisco sandbox item-level catalogue/inventory reads and HMAC-SHA256 inventory webhook adapter |
| `src/catalog.ts`, `src/orders.ts`, `src/payments.ts`, `src/shipments.ts` | Deterministic commerce authorities |
| `src/finance/` | Settlement policy, immutable ledger, and reconciliation |
| `db/migrations/` | Forward-only PostgreSQL schema and invariants |
| `test/` | Unit, integration, concurrency, security, and journey tests |
| `scripts/` | Explicit operational and evaluation commands |
| `docs/` | Handbook, product contracts, runbooks, audits, and history |

## Current operating boundary

The repository proves a strong deterministic core and broad local PostgreSQL coverage. That is not the same as public operational readiness.

- Core commerce paths are implemented and locally verified.
- The buyer checkout Flow and selected provider paths have a documented closed-beta lane, but current deployed state must be verified from protected runtime evidence.
- General live refunds, payouts, and courier operation remain gated by kill switches, exact-target certification, and reconciliation evidence.
- Registered cross-domain privacy deletion/anonymisation, exact legal holds and postconditions are implemented behind a default-off destructive-execution switch; external provider completion still requires reviewed evidence.
- Durable redacted lifecycle instrumentation, exact journey drivers, convergence scanners and outcome funnels are implemented; production baselines, alert delivery and exact-target operational evidence remain incomplete.
- Neo Commerce and Neo Homes have separate, default-off open-conversation switches. Enabling one accepts any valid WhatsApp sender only on that product's exact route; it does not enable provider side effects or certify a public transactional launch.
- Neo Homes MV-03 through MV-07 are implemented and production has an isolated, connected Homes route with its own number, credential, session, queue, profiles, and business state. The open Homes conversation beta remains distinct from payment, courier, administration, urgency purchase, and provider certification.

See [Capability status and roadmap](docs/handbook/08-capability-status-and-roadmap.md) for the evidence vocabulary and current boundaries.

## Security

Report security issues privately to the repository owner. Do not open a public issue containing credentials, customer data, private provider payloads, or exploit detail.
