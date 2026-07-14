# Implementation Worklog

## Status

Mode: product

Neo UI Reference is a Toolcraft-generated coded reference for Neo web UI phase work. It is not the production Neo app; phase implementation still happens in the parent Node/TypeScript app after porting the relevant generated UI code.

## Decision Trail

### Iteration 1 — Neo UI reference wiring

- Request: Wire the generated Toolcraft app so Neo can generate UI design/code first, then build normal app phases from that generated code.
- Task type: Schema, renderer, export, acceptance, and performance.
- User-visible result: The Toolcraft app renders coded Neo UI pages for catalogue, product detail, checkout, payment, tracking, disputes, seller trust, and group deals with page/state/scale controls and PNG export.
- Source/reference checked: User prompt, imagegen boards in `public/ui-references`, `src/app/app-schema.ts`, `src/app/neo-reference-renderer.tsx`, and local Toolcraft docs.
- Reference inputs: `public/ui-references/neo-mobile-commerce-flow.png`, `public/ui-references/neo-order-support-flow.png`, `public/ui-references/neo-responsive-group-deal.png`, `public/ui-references/neo-component-states.png`.
- Docs/contracts read: `docs/toolcraft/workflow.md`, `assembly-workflow.md`, `schema-reference.md`, `component-rules.md`, `acceptance-testing.md`, `renderer-technique.md`, `performance.md`, `decision-contract.md`.
- Contract rules applied: `runtime-shell-required`, `canvas-no-app-ui`, `controls-product-coverage`, `output-export-required`, `renderer-technique-inventory`, `acceptance-product-observable`, `performance-coverage-levels`, `persistence-policy-explicit`.
- Decision: Use a DOM custom renderer inside `ToolcraftApp canvasContent`, schema controls for page/state/scale/background/export, no timeline, no layers, and Canvas 2D only for export bytes.
- Alternatives rejected: A plain React route because it would bypass Toolcraft; an image-only board viewer because it would not provide generated UI code to port; Canvas-only/WebGL output because it would hide the reusable DOM/UI structure and add unnecessary workload.
- State/output mapping: `reference.page`, `reference.state`, and `reference.scale` drive the coded canvas UI; `appearance.background` and `export.includeBackground` drive preview/export background; `export.image.format` and `export.image.resolution` drive the footer export action.
- Files changed: `src/app/app-schema.ts`, `src/app/neo-reference-data.ts`, `src/app/neo-reference-renderer.tsx`, `src/routes/index.tsx`, `src/styles.css`, `src/app/app-acceptance.ts`, `src/app/app-performance.ts`, `src/app/app-schema.test.ts`, `e2e/app-controls.spec.ts`, `.agents/skills/*`, `docs/superpowers/*`.
- Verification: `pnpm typecheck` passed; `pnpm test` passed; `pnpm verify:final` passed; `pnpm verify:perf` passed.
- Verification: agent-browser unavailable for this local CLI performance checkpoint.
- Run: `pnpm verify:perf` passed with playwright-fallback browser performance checkpoint.
- Skipped checks: None.
- Risks: Risk: PNG export is a summary reference, not a pixel-perfect browser screenshot.

## Decisions

### Renderer

- Decision: Use DOM for preview and Canvas 2D for export.
- Reason: DOM output keeps generated UI code portable into Neo phases; Canvas 2D provides real image bytes for Toolcraft export.
- Evidence: `src/app/neo-reference-renderer.tsx`, `src/routes/index.tsx`, `src/app/app-performance.ts` rendererTechnique.

### Timeline

- Decision: No timeline.
- Reason: The UI reference is still output with no product animation or video export.
- Evidence: `src/app/app-schema.ts` omits `panels.timeline`.

### Layers

- Decision: No layers.
- Reason: The app has one generated reference surface, no user-editable layer objects.
- Evidence: `src/app/app-schema.ts` omits `panels.layers`.

### Controls

- Decision: Use schema controls for Page, State, Scale, Background Include, Background color, Image Format, Image Resolution, and Export PNG.
- Reason: Toolcraft owns controls, reset, history, settings transfer, layout, and acceptance.
- Evidence: `src/app/app-schema.ts` control targets and `src/app/app-acceptance.ts` rows.

### Export

- Decision: Expose Export PNG in sticky footer and honor `export.image.format`, `export.image.resolution`, `export.includeBackground`, and `appearance.background`.
- Reason: Product output apps need real output delivery through Toolcraft panel actions.
- Evidence: `src/routes/index.tsx` uses `createToolcraftPngExportCanvas`.

### Performance

- Decision: Treat preview scaling and 8K image export as workload targets.
- Reason: Static coded UI is low-count, scale changes resize the DOM reference, and export resolution changes generated image size.
- Evidence: `src/app/app-performance.ts` scenarios and workloadTargets; `pnpm verify:perf` passed with playwright-fallback browser performance checkpoint.

## Evidence

- Source reviewed: user prompt, generated image boards, Toolcraft docs, and app source.
- Contract applied: Toolcraft runtime shell, schema controls, canvas product output, standard PNG export, acceptance matrix, performance matrix.

## Verification

- Run: `pnpm typecheck` passed.
- Run: `pnpm test` passed.
- Run: `pnpm verify:final` passed.
- Verification: agent-browser unavailable for this local CLI performance checkpoint.
- Run: `pnpm verify:perf` passed with playwright-fallback browser performance checkpoint.

## Risks

- Risk: The Toolcraft reference app is a UI-code source, not production runtime code.
- Risk: Phase builders must port the relevant generated code into the parent Neo Node web stack instead of embedding Toolcraft in the production app.
