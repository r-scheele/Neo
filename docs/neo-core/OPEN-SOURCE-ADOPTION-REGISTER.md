# Open-Source Adoption Register

Last updated: 2026-12-23. Part of [#173](https://github.com/r-scheele/Neo/issues/173).

**One item is now in use:** `entities` 8.1.0 for [#810](https://github.com/r-scheele/Neo/issues/810), recorded below. Every other listed project remains a recommendation or a conditional decision for its named issue. No code or tests were copied from an upstream project. Neo already used Playwright for tests before this research.

The tables give one line per project. [Component records](#component-records) hold the
operational detail for everything recommended.

The reasons are in [Open-source research](OPEN-SOURCE-RESEARCH.md#delta-2026-12-22). Projects
assessed on 2026-12-15 stay in that document's source table; none of them has been
adopted either. Those marked conditional there, including Stagehand and A2UI, are **idea only**
here until they have a record.

## Decisions

- **Adopt:** use as a dependency or separate service once the issue is approved.
- **Adapt:** take an idea, or port a small piece with attribution.
- **Conditional:** consider only if the stated condition is met. Has a component record.
- **Idea only:** named as something to look at. **This is not a recommendation or an approved
  fallback.** It has no component record and cannot be adopted until a new decision adds one.
- **Avoid:** do not use for the stated purpose.

## Before changing a status to "In use"

Every item must be complete in the component's record below. A pending or unassigned field
blocks the change.

1. Exact released version, compared with the commit read here.
2. Licences of transitive dependencies, and of any models or data.
3. For copied code or tests: the file-level licence, the notice kept in the file and
   repository, and for Apache-2.0 a statement of changes and any NOTICE text.
4. Actual modifications, or "none" once that has been checked.
5. Security review result and a named maintenance owner.
6. Runtime and operational needs, confirmed by measurement where the record asks for it.
7. Exit plan, confirmed against the integration as built.
8. Integration-test evidence: test file, command, result and commit.
9. Neo pull request and file paths.

A component without a record cannot be adopted. Being named as an alternative, a fallback or
an exit plan inside another record is not a recommendation.

"Attribution needed" below assumes code is copied or shipped. Ideas alone need none, but
name the source in the pull request.

## Durable tasks and schedules

| Project | Repository | Commit | Licence | Decision | What we take | Attribution needed | Neo issues |
|---|---|---|---|---|---|---|---|
| pg-boss | [timgit/pg-boss](https://github.com/timgit/pg-boss) | `6d6e49e54470d79cdcad552fc68b75478821dd02` | MIT; Pro is separate and paid | Adapt | Schedule compare-and-set, claim fence, edge-case tests | MIT notice if tests or SQL are ported | #497, #522 |
| DBOS Transact | [dbos-inc/dbos-transact-ts](https://github.com/dbos-inc/dbos-transact-ts) | `3784f4994a0fc0e4b704c31df5248fd86ce33f92` | MIT; enterprise package proprietary | Adapt | Ownership check inside the write; step-name check | MIT notice if ported | #496, #522 |
| Graphile Worker | [graphile/worker](https://github.com/graphile/worker) | `14b31469629e40d0071f1fa125a887cdb000af8c` | MIT | Adapt | Edit only unlocked jobs | MIT notice if ported | #497 |
| Hatchet | [hatchet-dev/hatchet](https://github.com/hatchet-dev/hatchet) | `c36912bf003e990f4c50c6f8cfee2e4bdb7ffc30` | MIT | Avoid service; adapt idea | Ranking technique within one tenant; fairness between tenants is a Neo proposal | MIT notice if ported | #522 |
| Trigger.dev | [triggerdotdev/trigger.dev](https://github.com/triggerdotdev/trigger.dev) | `33ff850594f22d5bb0303c45cc9a5be500c6e039` | Apache-2.0 at root | Avoid | Nothing | None | #497 |

## Provider registry, MCP and OpenAPI

| Project | Repository | Commit | Licence | Decision | What we take | Attribution needed | Neo issues |
|---|---|---|---|---|---|---|---|
| MCP TypeScript SDK | [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk) | `be37b5cdb5842d3ba256162956489f1fdc06ab3a` | Moving from MIT to Apache-2.0; docs CC-BY-4.0 | Adopt client; adapt guard | `@modelcontextprotocol/client`; server-side address guard | Yes: keep notices and mark changes in ported code | #278, #500, #758 |
| Activepieces | [activepieces/activepieces](https://github.com/activepieces/activepieces) | `43b27a25514b15824832a30e2bdfcc732c93470c` | MIT, except `packages/ee` and `packages/server/api/src/app/ee` | Adapt | Action classes and manifest fields | MIT notice if ported; never from `ee` | #500 |
| Composio | [ComposioHQ/composio](https://github.com/ComposioHQ/composio) | `6f333e3d67e715e1a7d30db18c7d914a78818aa8` | MIT | Avoid service; adapt idea | Extra blocked address ranges | MIT notice if ported | #278, #500, #758 |
| Nango | [NangoHQ/nango](https://github.com/NangoHQ/nango) | `b3469ee1a278e177f683e6d5c4ff83adc4f211da` | Elastic License 2.0 | Avoid | No code or catalogue data | Do not copy | #500 |
| openapi-schema-validator | [seriousme/openapi-schema-validator](https://github.com/seriousme/openapi-schema-validator) | `c5b58e8074486452ba7315725973fa7c88411e7f` | MIT | Adopt | OpenAPI 3.0-3.2 validation of parsed objects | Keep MIT notice | #536 |
| Scalar | [scalar/scalar](https://github.com/scalar/scalar) | `63c27efece3ddccbd467c90f7f662644d36d02f7` | MIT | Conditional: only if the first choice fails | Fallback validator | Keep MIT notice | #536 |
| swagger-parser | [APIDevTools/swagger-parser](https://github.com/APIDevTools/swagger-parser) | `4e6bc902e2e9daaf7a48dc070aeb1c802889ccb5` | MIT | Avoid | Nothing | None | #536 |
| oas | [readmeio/oas](https://github.com/readmeio/oas) | `2c0e702012f7c99a901435ffade860b174c23da6` | MIT (`packages/oas`) | Avoid | Nothing | None | #536 |

## Web reads and browser execution

| Project | Repository | Commit | Licence | Decision | What we take | Attribution needed | Neo issues |
|---|---|---|---|---|---|---|---|
| Firecrawl JavaScript SDK | [firecrawl/firecrawl](https://github.com/firecrawl/firecrawl) (`apps/js-sdk/firecrawl`) | `25528c1c5e872a67638ddabebeffc331f6d77db2` | MIT; hosted service has separate terms | Avoid at this version | Nothing; it cannot refuse redirects | None | #632, #693, #694 |
| Firecrawl hosted API | [API documentation](https://docs.firecrawl.dev/) | Not applicable: hosted service | Hosted terms dated 2026-10-07 | Conditional on #694 | Read API, called through Neo's own client | None; terms apply | #632, #693, #694 |
| Firecrawl server | [firecrawl/firecrawl](https://github.com/firecrawl/firecrawl) | `25528c1c5e872a67638ddabebeffc331f6d77db2` | AGPL-3.0 | Avoid | Nothing | Do not copy | #632, #693 |
| Playwright | [microsoft/playwright](https://github.com/microsoft/playwright) | `3e38e4b306c5b944b6efe854ab6c9c9a2f94b52a` | Apache-2.0, with NOTICE | Adopt for #171; already used for tests | Browser driver in an isolated worker | Licence and NOTICE if shipped | #171 |
| Browser Use | [browser-use/browser-use](https://github.com/browser-use/browser-use) | `68dd14f0b5203a086dac0f50acee6b3322e4bd7f` | MIT | Avoid | Nothing | None | #171 |
| Steel | [steel-dev/steel-browser](https://github.com/steel-dev/steel-browser) | `057e845fa9332d9d9592a5bc3efe8811a4bbe7eb` | Apache-2.0 | Avoid for now | Nothing | None | #171 |
| Skyvern | [Skyvern-AI/skyvern](https://github.com/Skyvern-AI/skyvern) | `f41daf5e013d634c14ba2fc6eb9880df03eaeaf3` | AGPL-3.0 | Avoid | Nothing | Do not copy | #171 |
| entities | [fb55/entities](https://github.com/fb55/entities) | `c71f5625c6bb604c63fb62ff500736b4563c4c00` (v8.1.0) | BSD-2-Clause; no transitive dependencies | **Adopt (in use)** | HTML entity decoding for the #810 internal bounded parser | Keep BSD-2 notice if shipped | #810 |
| node-html-parser | [taoqf/node-html-parser](https://github.com/taoqf/node-html-parser) | `b355073208b74f6d54c24ea39350defa57079437` (v9.0.22) | MIT | Avoid for #810 | Nothing; DOM parser needed a second scanner whose grammar diverged and malformed input caused quadratic CPU | Do not copy | #810 |
| Cheerio | [cheeriojs/cheerio](https://github.com/cheeriojs/cheerio) | `e3c7aaf9ed64fe3cb9a181e58a41c0fdd6dbfbfc` (v1.2.0) | MIT; transitive BSD-2-Clause, ISC, MIT | Avoid at this version | Nothing; audit reported unresolved high advisories | Do not copy | #810 |

## Document scanning and extraction

| Project | Repository | Commit | Licence | Decision | What we take | Attribution needed | Neo issues |
|---|---|---|---|---|---|---|---|
| ClamAV | [Cisco-Talos/clamav](https://github.com/Cisco-Talos/clamav) | `206f853cdf80c99733fdf8ba46894461f97ac3d1` | GPL-2.0, plus bundled component licences | Conditional on about 4 GiB of memory | Unmodified daemon as a separate service | GPL duties if Neo distributes it; do not link or copy | #643, #512 |
| Tesseract | [tesseract-ocr/tesseract](https://github.com/tesseract-ocr/tesseract) | `86c6c547f9377e4e0211509ba9f40203d2e413e6` | Apache-2.0; Leptonica BSD-2-Clause | Adopt as baseline | OCR binary in a separate image | Licence texts if shipped; check language data | #642 |
| Docling | [docling-project/docling](https://github.com/docling-project/docling) | `090c784658c79ca9caaab66fc4abbf55ea21d8c5` | MIT code; models licensed separately | Conditional | Table and layout extraction | MIT notice and model licences | #642 |
| PaddleOCR | [PaddlePaddle/PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) | `5cf92330404ea5860077b488557bdce2268e980e` | Apache-2.0; check models separately | Conditional | Benchmark only | Licence texts if shipped | #642 |
| Apache Tika | [apache/tika](https://github.com/apache/tika) | `724c585d6ca5da02d3f68a139b0d9d3576be2e43` | Apache-2.0, with NOTICE | Avoid for now | Nothing | None | #642 |
| Unstructured | [Unstructured-IO/unstructured](https://github.com/Unstructured-IO/unstructured) | `e6c7de34781296c54d5254a590488650a8fb62bf` | Apache-2.0 | Avoid | Nothing | None | #642 |

## Other projects

No Neo issue is assigned unless one is shown.

| Project | Repository | Commit | Licence | Decision | What we take | Attribution needed | Neo issues |
|---|---|---|---|---|---|---|---|
| SurveyJS Form Library | [surveyjs/survey-library](https://github.com/surveyjs/survey-library) | `ac25572dd5ddbcf8772fd9cbcbcb847d9ecd4467` | MIT; Survey Creator is commercial | Idea only | Web form rendering, if needed | Keep MIT notice | None |
| Form.io | [formio/formio](https://github.com/formio/formio) | `8b9fe9a29dfcd452f1ab7385b8921b06b70eb6dc` | OSL-3.0 | Avoid | Nothing | Do not copy | None |
| Novu | [novuhq/novu](https://github.com/novuhq/novu) | `227500d60683af1d20cf088fa0ad6e70c470e819` | MIT, with proprietary enterprise parts | Avoid | Nothing | None | None |
| OpenTelemetry JS | [open-telemetry/opentelemetry-js](https://github.com/open-telemetry/opentelemetry-js) | `a87d84147cf5f66c6a9155ff73f0aa594f73388f` | Apache-2.0 | Idea only | Tracing, if Neo adds it | Licence text if shipped | #98 |
| Langfuse | [langfuse/langfuse](https://github.com/langfuse/langfuse) | `47805ed2f05b0856ead926b806cdc64a22f4cfaa` | MIT, except `ee` folders | Avoid for now | Nothing | None | #98 |
| Phoenix | [Arize-ai/phoenix](https://github.com/Arize-ai/phoenix) | `ab69d292440ad398423ad401d337291a1364b191` | Elastic License 2.0; some client packages Apache-2.0 | Avoid | Nothing | Do not copy server code | #98 |
| promptfoo | [promptfoo/promptfoo](https://github.com/promptfoo/promptfoo) | `f248b59b641d350a86b1776a40d4e01a9b8ec395` | MIT | Idea only | Development-only evaluation | Keep MIT notice | None |
| Mastra | [mastra-ai/mastra](https://github.com/mastra-ai/mastra) | `d98a50b2dce824e493670a088481b4d5e53dae66` | Apache-2.0, except `ee` folders | Avoid | Nothing | None | None |
| OpenAI Agents SDK | [openai/openai-agents-js](https://github.com/openai/openai-agents-js) | `441e7e54e82995e2ec7142159fb285172c55f5f3` | MIT | Avoid | Nothing | None | None |
| Pydantic AI | [pydantic/pydantic-ai](https://github.com/pydantic/pydantic-ai) | `cf3159ce4aec736bfa221e19906d423f40a94b50` | MIT | Avoid | Nothing | None | None |

## Component records

These cover everything recommended for adoption, conditional external services, and ideas
to adapt. **Every record is a recommendation.** No component has been modified, integrated
or tested in Neo. "Unassigned" means no person has accepted ownership.

### MCP TypeScript client

- **Decision and issue:** adopt for #278.
- **Why:** it is the official implementation of a protocol that is still changing.
- **Alternatives:** hand-written client (more protocol and OAuth risk); Composio (sends customer credentials to another service).
- **Version:** 2.6.0 declared at the commit read. Exact release to pin: pending.
- **Runtime and operations:** Node 20 or later; eight direct dependencies; no extra service.
- **Security notes:** requirements MCP-R1 to R4 and MCP-S1 to S6 in the [research](OPEN-SOURCE-RESEARCH.md#delta-2026-12-22). No private-address check found. No `stdio`.
- **Actual modifications:** pending; none planned.
- **Maintenance owner:** unassigned; #278 must name one. Re-run redirect and resend tests on every upgrade.
- **Exit plan:** keep it behind a Neo interface that exposes no SDK types, so it can be replaced without changing tools or stored records.
- **Integration-test evidence:** pending.

### MCP outbound address guard (ported code)

- **Decision and issue:** adapt for #758; used by #278 and #500.
- **Why:** it checks every resolved address and pins the connection, and is small enough to own.
- **Alternatives:** Composio's guard (MIT, useful for extra ranges); Nango's (cannot be copied); Neo's current check (has gaps).
- **Source:** `packages/server/src/ext/events/specialAddresses.ts` and `node.ts`.
- **File-level licence:** neither file has a licence header. Both were first added on 2026-12-15 in commit `abf757e99`, after the repository's 2026-01-13 rule that new code is Apache-2.0. Treat both as **Apache-2.0**. Recheck if porting from another commit or file.
- **Runtime and operations:** Node built-ins only. It uses its own DNS resolver, not the operating system's lookup, so hosts-file names will not resolve.
- **Security notes:** the source only sends webhook POSTs, skips its checks and allows HTTP for origins marked trusted, accepts address literals, and returns redirect responses. Neo needs HTTPS only, no literals, approved hosts, and an error on every redirect.
- **Actual modifications:** pending. Expected: the changes above with no trusted-origin bypass, two extra blocked ranges, response streaming and a `fetch` interface.
- **Maintenance owner:** unassigned; #758 must name one. Watch upstream and IANA range changes.
- **Exit plan:** Neo owns the copy, so there is no package to remove. Keep one module so it can be replaced in one place.
- **Integration-test evidence:** pending. Work is under way in draft PR #765, which describes an original implementation with no copied code; its handling of malformed replies is still being repaired. If it merges that way, change this record to ideas only.

### @seriousme/openapi-schema-validator

- **Decision and issue:** adopt for #536.
- **Why:** supports OpenAPI 3.0, 3.1 and 3.2, and resolves references only inside the document.
- **Alternatives:** Scalar (pre-1.0, fallback); swagger-parser (no 3.2, fetches external references); `oas` (more dependencies).
- **Version:** 2.12.0 at the commit read. Exact release to pin: pending.
- **Runtime and operations:** in-process; adds `ajv`, `ajv-draft-04`, `ajv-formats` and `yaml`. Needs input size and depth limits.
- **Security notes:** a one-line string is read as a file path. Pass only a copy of a parsed object.
- **Actual modifications:** pending; none planned.
- **Maintenance owner:** unassigned; #536 must name one.
- **Exit plan:** hide it behind one validate function; if it must go, complete the Scalar record below and re-run the same fixtures.
- **Integration-test evidence:** pending; must prove import touches no file or network.

### Scalar OpenAPI validator (fallback)

- **Decision and issue:** conditional for #536, only if `@seriousme/openapi-schema-validator` fails Neo's fixtures or stops being maintained.
- **Why:** it also has 3.0, 3.1 and 3.2 schemas.
- **Alternatives:** the first choice above; refusing OpenAPI import.
- **Version:** `@scalar/openapi-validator` 0.1.35 at the commit read. Exact release to pin: pending.
- **Runtime and operations:** in-process; adds `@scalar/helpers`, `@scalar/json-schema-validator`, `@scalar/types` and `yaml`. Node version and size: pending.
- **Security notes:** pre-1.0, so expect breaking changes. Its handling of strings, files, URLs and external references has **not** been reviewed and must be first.
- **Actual modifications:** pending; none planned.
- **Maintenance owner:** unassigned; the #536 owner must accept it.
- **Exit plan:** the same single validate function as the first choice.
- **Integration-test evidence:** pending; must pass the same fixtures and no-network test.

### Playwright (browser worker)

- **Decision and issue:** adopt for #171. Current use in Neo is for tests only.
- **Why:** Neo already uses it in tests, and it is a driver rather than an agent.
- **Alternatives:** Stagehand (idea only); Browser Use (runs model-written Python); Steel (unauthenticated API); Skyvern (AGPL).
- **Version:** the commit read is an unreleased 1.67.0-next. Released version for the worker: pending.
- **Runtime and operations:** separate worker and image with browser binaries. Memory per session: not measured.
- **Security notes:** BR-1, one submit per confirmation; set `chromiumSandbox: true`; run as non-root with a seccomp profile; enforce hosts at the network; no database or provider secrets.
- **Actual modifications:** pending; none planned.
- **Maintenance owner:** unassigned; #171 must name one. Browser security updates need a schedule.
- **Exit plan:** keep it behind the existing browser runtime interface; stop the worker and hand tasks to a person.
- **Integration-test evidence:** pending; must include BR-1. Existing Playwright tests do not count.

### Tesseract

- **Decision and issue:** adopt as the local baseline for #642, if fixtures support it.
- **Why:** native program, no model service, and data stays on Neo's server.
- **Alternatives:** Docling and PaddleOCR (heavier, separate model licences); Tika and Unstructured (avoided); managed OCR (data leaves Neo).
- **Version:** 5.5.6 at the commit read. Package and language data to pin: pending.
- **Runtime and operations:** own image with Leptonica, language data and a PDF-to-image tool. Choosing that tool needs its own licence check. Memory and speed: not measured.
- **Security notes:** scanned files only; separate process, no network, read-only file system, limits on time, memory, pages and pixels.
- **Actual modifications:** pending; none planned.
- **Maintenance owner:** unassigned; #642 must name one.
- **Exit plan:** keep a neutral result (text, page, position, confidence) so the engine can change; fall back to asking the customer.
- **Integration-test evidence:** pending; needs the labelled fixtures in #642.

### Docling (candidate)

- **Decision and issue:** conditional for #642, only if Tesseract fails on tables or layout in Neo's fixtures.
- **Why:** it extracts tables and page layout, which plain OCR does not.
- **Alternatives:** Tesseract with customer confirmation; managed extraction, listed in #642.
- **Version:** 2.159.1 at the commit read. Exact release and models to pin: pending.
- **Runtime and operations:** Python 3.10 or later in its own image. Upstream describes the base as about 50 MB, before PDF, OCR and model extras. Memory and speed: not measured.
- **Security notes:** scanned files only; no network at run time, so models must be built into the image; keep remote services and external plugins off.
- **Licences:** MIT code. Each model has its own licence, not yet checked.
- **Actual modifications:** pending; none planned.
- **Maintenance owner:** unassigned; #642 must name one who can maintain Python.
- **Exit plan:** the same neutral result as Tesseract; remove the image.
- **Integration-test evidence:** pending; needs the labelled fixtures in #642.

### PaddleOCR (benchmark candidate)

- **Decision and issue:** conditional for #642, for a **benchmark only**, if Tesseract fails on phone photos. Production use needs a new decision.
- **Why:** it is a separate OCR engine to compare on difficult photos.
- **Alternatives:** Tesseract with better image preparation; asking for a clearer photo.
- **Version:** pending; none was read from the package metadata.
- **Runtime and operations:** Python 3.9 or later with PaddleX. Memory, speed and image size: not measured.
- **Security notes:** synthetic or approved fixtures only; no network at run time; no customer documents.
- **Licences:** Apache-2.0 code. Models not yet checked.
- **Actual modifications:** pending; none planned.
- **Maintenance owner:** unassigned; the #642 benchmark owner must accept it.
- **Exit plan:** delete the benchmark image; nothing in Neo may depend on it.
- **Integration-test evidence:** pending.

### entities 8.1.0 (in use for #810)

- **Decision and issue:** adopt for #810. `platform/neo-api/package.json` pins `"entities": "8.1.0"`; used only in `platform/neo-api/src/neo-core/public-read.ts` via `decodeHTML`. HTML and feed-XML parsing/tokenising are implemented internally in that module as strict bounded linear scanners, with no DOM parser dependency.
- **Why:** bounded static HTML/XML extraction needs entity decoding, not a general-purpose DOM library. A dedicated entity decoder keeps the runtime dependency tree to one small dependency and lets the parser enforce element/depth/attribute caps during a single linear pass.
- **Alternatives:** Cheerio 1.2.0 (MIT) was rejected because `npm audit --omit=dev --audit-level=high --workspace @neo/api` reported 9 vulnerabilities (8 high, 1 moderate) in its locked transitive tree with no non-breaking fix (reproduced in `cheerio-audit-1.2.0.json`). `node-html-parser` 9.0.22 (MIT, 0 audit findings) was then evaluated and rejected after repeated independent reviews found its tokenizer diverged from any separate pre-parse bounds scanner and malformed/in-limit inputs triggered quadratic synchronous CPU and memory (for example malformed declarations/comments/quotes and deeply nested tags); replacing the DOM parser removed that duplication. Plain regex parsing was rejected as error-prone.
- **Version:** 8.1.0, upstream tag commit `c71f5625c6bb604c63fb62ff500736b4563c4c00` read 2026-12-23. Exact pin.
- **Licences and transitive dependencies:** BSD-2-Clause; `entities@8.1.0` declares no runtime dependencies (verified in `platform/neo-api/node_modules/entities/package.json` and `package-lock.json`). The package LICENSE file is present; no code copied.
- **Runtime and operations:** in-process pure JavaScript/TypeScript; no service, credential or configuration. Node 24.16.0 used for verification. `createPublicReader` snapshots and freezes the validated policy. The internal HTML scanner rejects more than 20,000 elements, nesting deeper than 256, more than 20,000 attributes total or more than 64 attributes on one element, and malformed tags/attributes, unterminated comments/quotes/raw-text elements or declarations/PIs; it extracts links, meta fields, title, bounded JSON-LD scripts and text in the same linear pass and ignores inert `<template>` content. Response bytes, text characters, links, JSON-LD and feed entries remain separately capped. The XML feed scanner caps elements (10,000), attributes (10,000 total/64 per element), nesting (128), DOCTYPE/entity declarations and unsupported versions/namespaces. npm locks the decoder under the API workspace; existing workspace dependencies are otherwise unchanged except lockfile normalisation.
- **Security notes:** only parsed untrusted response bodies; no scripts execute, no browser, no network, no cookies. Decoded text/attributes are bounded untrusted data; JSON-LD objects are copied with own-property definitions so `__proto__`/`constructor` keys cannot mutate prototypes. Entity lookup uses standard named/numeric decoding only. Redirects and non-public addresses are refused by the existing #758 guard before any socket; 401/403 stay denied and are not retried; unsolicited 304 is refused.
- **Actual modifications:** none to upstream code; only the public `decodeHTML` API is called.
- **Maintenance owner:** repository owner `r-scheele` for `@neo/api`, with the #810 follow-ups recorded in `docs/neo-core/FIRECRAWL-READS.md`; review before any major upgrade.
- **Exit plan:** `createPublicReader` returns Neo-owned `PublicPage`/`PublicFeed` types. The internal scanner/XML parser and decoder are isolated in `public-read.ts`; replace the decoder import or scanner helpers without changing callers or stored fields, then re-run the same fixtures and audit.
- **Integration-test evidence:** `platform/neo-api/test/public-read.test.ts` — focused fixture tests pass on Node 24.16.0 via `cd platform/neo-api && node --test --test-concurrency=1 --import tsx --test-reporter=spec test/public-read.test.ts`; no live HTTP request. `platform/neo-api` `npm audit --omit=dev --audit-level=high` reports 0 vulnerabilities. The #758 guard's 304 test runs in `platform/neo-api/test/guarded-https.test.ts`.

### Firecrawl hosted API, through Neo's own client

- **Decision and issue:** conditional for #632 and #693. **Blocked by #694** until commercial use is confirmed in writing, and by #758 for the client.
- **Why:** reads varied public pages without Neo running browsers for them.
- **Alternatives:** official feeds first; Tavily or Apify under #693; the JavaScript SDK (avoided: it cannot refuse redirects); self-hosting (AGPL and heavy).
- **Version:** API v2, as used by SDK 4.61.0 at the commit read. Exact contract to pin: pending.
- **Runtime and operations:** paid external service; needs an API key, credit limits and monitoring. No new package. Cost: not measured.
- **Security notes:** requirement FC-1, one POST per call with redirects refused; public URLs only; no customer data; treat page content as untrusted.
- **Actual modifications:** not applicable to a hosted API; adapter pending.
- **Maintenance owner:** unassigned; #632 must name one, including for API type changes.
- **Exit plan:** neutral read contract with stored source and time; disable the provider and fall back to feeds or "unavailable".
- **Integration-test evidence:** pending; use a fake service until #694 is settled.

### ClamAV daemon

- **Decision and issue:** conditional for #643 and #512, on memory and an operator.
- **Why:** files stay on Neo's server, and it fits the existing inspection step through a small client.
- **Alternatives:** managed object-storage scanning, already listed in #643; keeping uploads closed.
- **Version:** release to pin: pending. Signature updates are separate from the engine.
- **Runtime and operations:** separate service; vendor guidance is 3 GiB minimum and 4 GiB preferred; daily signature updates; monitoring for stale signatures.
- **Security notes:** private socket; `HeuristicAlerts`, `AlertExceedsMax` and `AlertEncrypted` on. These do not cover every case, so unsupported or incomplete inspection stays unresolved.
- **Actual modifications:** pending; none planned. Do not link or copy its code.
- **Maintenance owner:** unassigned; #643 must name an operator.
- **Exit plan:** keep the accepted/rejected inspection interface and replace the service behind it. Files stay closed during the change.
- **Integration-test evidence:** pending; must cover clean, rejected, encrypted, oversized, stale, timeout and outage cases.

### Schedule and lease ideas

- **Decision and issue:** adapt ideas from pg-boss, DBOS Transact and Graphile Worker for #496, #497 and #522. Hatchet supplies a ranking technique only; fairness between tenants is Neo's own proposal.
- **Why:** Neo keeps one queue and gains proven rules.
- **Alternatives:** adding any of them as a runtime (duplicates the queue).
- **Runtime and operations:** no new package or service.
- **Security notes:** always require the claim token; pg-boss's own fence allows a caller to omit it.
- **Actual modifications:** pending; no code copied. If SQL or tests are ported, record the files and MIT notice here.
- **Maintenance owner:** unassigned; the owner of Neo's queue should take it.
- **Exit plan:** not needed for ideas; schema changes follow Neo's additive migration rules.
- **Integration-test evidence:** pending; needs PostgreSQL tests with two workers.

### Provider manifest ideas

- **Decision and issue:** adapt ideas from Activepieces for #500, and Composio's extra address ranges for #758.
- **Why:** both show useful fields and gaps without needing their platforms.
- **Alternatives:** Nango's catalogue (cannot be copied); adopting either platform (moves credentials and execution outside Neo).
- **Runtime and operations:** no new package or service.
- **Security notes:** no scripts, templates or expressions; an action without a declared effect cannot be published.
- **Actual modifications:** pending; no code copied. Never take code from Activepieces' `ee` folders.
- **Maintenance owner:** unassigned; #500 must name one.
- **Exit plan:** not needed for ideas; the manifest format is Neo's own.
- **Integration-test evidence:** pending.
