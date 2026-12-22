# Open-Source Adoption Register

Last updated: 2026-12-22. Part of [#173](https://github.com/r-scheele/Neo/issues/173).

**Nothing in this register has been adopted yet.** No listed project has been added as a
production dependency because of this research, and no code or tests have been copied from
one. "Adopt" and "Adapt" are recommendations for the named issue. Neo already used
Playwright for tests before this research.

The reasons are in [Open-source research](OPEN-SOURCE-RESEARCH.md#delta-2026-12-22). Projects
assessed on 2026-12-15 stay in that document's source table; none of them has been
adopted either.

## Decisions

- **Adopt:** use as a dependency or separate service once the issue is approved.
- **Adapt:** take an idea, or port a small piece with attribution.
- **Conditional:** consider only if a stated need is shown.
- **Avoid:** do not use for the stated purpose.

## Before changing a status to "In use"

1. Record the exact released version and compare its contents with the commit read here.
2. Check the licences of its transitive dependencies, and of any models or data.
3. For copied code or tests, keep the copyright and licence notice in the file and add the
   notice to the repository. For Apache-2.0, mark changes and carry any NOTICE text.
4. Update the row with the Neo pull request and file paths.

"Attribution needed" below assumes code is copied or shipped. Ideas alone need none, but
name the source in the pull request.

## Durable tasks and schedules

| Project | Repository | Commit | Licence | Decision | What we take | Attribution needed | Neo issues |
|---|---|---|---|---|---|---|---|
| pg-boss | [timgit/pg-boss](https://github.com/timgit/pg-boss) | `6d6e49e54470d79cdcad552fc68b75478821dd02` | MIT; Pro is separate and paid | Adapt | Schedule compare-and-set, claim fence, edge-case tests | MIT notice if tests or SQL are ported | #497, #522 |
| DBOS Transact | [dbos-inc/dbos-transact-ts](https://github.com/dbos-inc/dbos-transact-ts) | `3784f4994a0fc0e4b704c31df5248fd86ce33f92` | MIT; enterprise package proprietary | Adapt | Ownership check inside the write; step-name check | MIT notice if ported | #496, #522 |
| Graphile Worker | [graphile/worker](https://github.com/graphile/worker) | `14b31469629e40d0071f1fa125a887cdb000af8c` | MIT | Adapt | Edit only unlocked jobs | MIT notice if ported | #497 |
| Hatchet | [hatchet-dev/hatchet](https://github.com/hatchet-dev/hatchet) | `c36912bf003e990f4c50c6f8cfee2e4bdb7ffc30` | MIT | Avoid service; adapt idea | Per-tenant ranking | MIT notice if ported | #522 |
| Trigger.dev | [triggerdotdev/trigger.dev](https://github.com/triggerdotdev/trigger.dev) | `33ff850594f22d5bb0303c45cc9a5be500c6e039` | Apache-2.0 at root | Avoid | Nothing | None | #497 |

## Provider registry, MCP and OpenAPI

| Project | Repository | Commit | Licence | Decision | What we take | Attribution needed | Neo issues |
|---|---|---|---|---|---|---|---|
| MCP TypeScript SDK | [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk) | `be37b5cdb5842d3ba256162956489f1fdc06ab3a` | Moving from MIT to Apache-2.0; docs CC-BY-4.0 | Adopt client; adapt guard | `@modelcontextprotocol/client`; server-side address guard | Yes: keep notices and mark changes in ported code | #278, #500 |
| Activepieces | [activepieces/activepieces](https://github.com/activepieces/activepieces) | `43b27a25514b15824832a30e2bdfcc732c93470c` | MIT, except `packages/ee` and `packages/server/api/src/app/ee` | Adapt | Action classes and manifest fields | MIT notice if ported; never from `ee` | #500 |
| Composio | [ComposioHQ/composio](https://github.com/ComposioHQ/composio) | `6f333e3d67e715e1a7d30db18c7d914a78818aa8` | MIT | Avoid service; adapt idea | Extra blocked address ranges | MIT notice if ported | #278, #500 |
| Nango | [NangoHQ/nango](https://github.com/NangoHQ/nango) | `b3469ee1a278e177f683e6d5c4ff83adc4f211da` | Elastic License 2.0 | Avoid | No code or catalogue data | Do not copy | #500 |
| openapi-schema-validator | [seriousme/openapi-schema-validator](https://github.com/seriousme/openapi-schema-validator) | `c5b58e8074486452ba7315725973fa7c88411e7f` | MIT | Adopt | OpenAPI 3.0-3.2 validation of parsed objects | Keep MIT notice | #536 |
| Scalar | [scalar/scalar](https://github.com/scalar/scalar) | `63c27efece3ddccbd467c90f7f662644d36d02f7` | MIT | Conditional | Fallback validator | Keep MIT notice | #536 |
| swagger-parser | [APIDevTools/swagger-parser](https://github.com/APIDevTools/swagger-parser) | `4e6bc902e2e9daaf7a48dc070aeb1c802889ccb5` | MIT | Avoid | Nothing | None | #536 |
| oas | [readmeio/oas](https://github.com/readmeio/oas) | `2c0e702012f7c99a901435ffade860b174c23da6` | MIT (`packages/oas`) | Avoid | Nothing | None | #536 |

## Web reads and browser execution

| Project | Repository | Commit | Licence | Decision | What we take | Attribution needed | Neo issues |
|---|---|---|---|---|---|---|---|
| Firecrawl JavaScript SDK | [firecrawl/firecrawl](https://github.com/firecrawl/firecrawl) (`apps/js-sdk/firecrawl`) | `25528c1c5e872a67638ddabebeffc331f6d77db2` | MIT; hosted service has separate terms | Conditional on #694 | Read client behind Neo's adapter | Keep MIT notice | #632, #693, #694 |
| Firecrawl server | [firecrawl/firecrawl](https://github.com/firecrawl/firecrawl) | `25528c1c5e872a67638ddabebeffc331f6d77db2` | AGPL-3.0 | Avoid | Nothing | Do not copy | #632, #693 |
| Playwright | [microsoft/playwright](https://github.com/microsoft/playwright) | `3e38e4b306c5b944b6efe854ab6c9c9a2f94b52a` | Apache-2.0, with NOTICE | Adopt for #171; already used for tests | Browser driver in an isolated worker | Licence and NOTICE if shipped | #171 |
| Browser Use | [browser-use/browser-use](https://github.com/browser-use/browser-use) | `68dd14f0b5203a086dac0f50acee6b3322e4bd7f` | MIT | Avoid | Nothing | None | #171 |
| Steel | [steel-dev/steel-browser](https://github.com/steel-dev/steel-browser) | `057e845fa9332d9d9592a5bc3efe8811a4bbe7eb` | Apache-2.0 | Avoid for now | Nothing | None | #171 |
| Skyvern | [Skyvern-AI/skyvern](https://github.com/Skyvern-AI/skyvern) | `f41daf5e013d634c14ba2fc6eb9880df03eaeaf3` | AGPL-3.0 | Avoid | Nothing | Do not copy | #171 |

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
| SurveyJS Form Library | [surveyjs/survey-library](https://github.com/surveyjs/survey-library) | `ac25572dd5ddbcf8772fd9cbcbcb847d9ecd4467` | MIT; Survey Creator is commercial | Conditional | Web form rendering, if needed | Keep MIT notice | None |
| Form.io | [formio/formio](https://github.com/formio/formio) | `8b9fe9a29dfcd452f1ab7385b8921b06b70eb6dc` | OSL-3.0 | Avoid | Nothing | Do not copy | None |
| Novu | [novuhq/novu](https://github.com/novuhq/novu) | `227500d60683af1d20cf088fa0ad6e70c470e819` | MIT, with proprietary enterprise parts | Avoid | Nothing | None | None |
| OpenTelemetry JS | [open-telemetry/opentelemetry-js](https://github.com/open-telemetry/opentelemetry-js) | `a87d84147cf5f66c6a9155ff73f0aa594f73388f` | Apache-2.0 | Conditional | Tracing, if Neo adds it | Licence text if shipped | #98 |
| Langfuse | [langfuse/langfuse](https://github.com/langfuse/langfuse) | `47805ed2f05b0856ead926b806cdc64a22f4cfaa` | MIT, except `ee` folders | Avoid for now | Nothing | None | #98 |
| Phoenix | [Arize-ai/phoenix](https://github.com/Arize-ai/phoenix) | `ab69d292440ad398423ad401d337291a1364b191` | Elastic License 2.0; some client packages Apache-2.0 | Avoid | Nothing | Do not copy server code | #98 |
| promptfoo | [promptfoo/promptfoo](https://github.com/promptfoo/promptfoo) | `f248b59b641d350a86b1776a40d4e01a9b8ec395` | MIT | Conditional | Development-only evaluation | Keep MIT notice | None |
| Mastra | [mastra-ai/mastra](https://github.com/mastra-ai/mastra) | `d98a50b2dce824e493670a088481b4d5e53dae66` | Apache-2.0, except `ee` folders | Avoid | Nothing | None | None |
| OpenAI Agents SDK | [openai/openai-agents-js](https://github.com/openai/openai-agents-js) | `441e7e54e82995e2ec7142159fb285172c55f5f3` | MIT | Avoid | Nothing | None | None |
| Pydantic AI | [pydantic/pydantic-ai](https://github.com/pydantic/pydantic-ai) | `cf3159ce4aec736bfa221e19906d423f40a94b50` | MIT | Avoid | Nothing | None | None |
