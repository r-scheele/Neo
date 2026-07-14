# Neo UI Reference Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Wire the Toolcraft app into a Neo UI reference viewer backed by the generated image boards.

**Architecture:** Keep the Toolcraft runtime shell. Add schema controls, one product renderer, acceptance/performance metadata, worklog evidence, and Neo repo docs that point future phase work at this reference app.

**Tech Stack:** React, TypeScript, Vite, Toolcraft runtime, Playwright, Node test.

---

## Renderer Technique Decision Matrix

- sourceRepresentation: `mixed`
- productRepresentation: `mixed`
- previewRenderer: `dom`
- exportRenderer: `canvas-2d`
- rendererWorkload: `simple-composition`
- rendererStrategy: `dom`
- whyNotAlternativeStrategies: DOM keeps generated UI code portable into Neo phases; Canvas-only would hide product-quality export behavior and implementation structure; SVG/WebGL/WebGPU are unnecessary.
- fidelityRisks: export is a compact reference summary.
- performanceRisks: 8K PNG export is the only workload-sensitive path.

## Renderer Layer Inventory

- backgroundLayer: none; the background is schema-controlled through `appearance.background`.
- productForegroundLayer: `coded-ui-reference` DOM layer plus `source-board-reference` DOM composite reference.
- editingHandlesLayer: none.
- exportComposite: `export-composite` Canvas 2D pass.

## Render Pipeline Inventory

- `dom-reference` pass: text-layout preview, cacheKey from page, state, scale, background, and include-background values.
- `export-canvas` pass: export-only Canvas 2D PNG/JPG bytes.
- control-change, control-drag, export, viewport-zoom, and viewport-drag interactions are mapped in `app-performance.ts`; viewport interactions do not invalidate renderer passes.

### Task 1: Reference Viewer

**Files:**
- Create: `src/app/neo-reference-data.ts`
- Create: `src/app/neo-reference-renderer.tsx`
- Modify: `src/routes/index.tsx`
- Modify: `src/styles.css`

- [ ] Add typed board/page/state data.
- [ ] Render selected board image and implementation notes inside `canvasContent`.
- [ ] Keep renderer DOM-only and mark output with `data-toolcraft-product-output`.

### Task 2: Toolcraft Schema And Export

**Files:**
- Modify: `src/app/app-schema.ts`
- Modify: `src/routes/index.tsx`

- [ ] Add schema controls for board, page focus, state focus, background, image export, and Export PNG.
- [ ] Add `onPanelAction` that uses `createToolcraftPngExportCanvas` and runtime state for background, include-background, format, and resolution.

### Task 3: Acceptance And Worklog

**Files:**
- Modify: `src/app/app-acceptance.ts`
- Modify: `src/app/app-performance.ts`
- Modify: `docs/toolcraft/agent-worklog.md`
- Modify: `e2e/app-controls.spec.ts`

- [ ] Switch product readiness to product mode.
- [ ] Add acceptance rows for visible controls and export.
- [ ] Keep performance workload simple: DOM still renderer, no layers, no timeline.
- [ ] Add focused Playwright tests named from acceptance rows.

### Task 4: Neo Docs

**Files:**
- Modify: `/Users/Abdul/Desktop/code/neo-app/docs/ARCHITECTURE.md`
- Modify: `/Users/Abdul/Desktop/code/neo-app/docs/NEO_CODEX_PHASE_PROMPTS.md`
- Modify: `/Users/Abdul/Desktop/code/neo-app/AGENTS.md`

- [ ] Record that UI reference design was delegated to `neo-ui-reference`.
- [ ] Keep Phase 3.4 implementation prompt pointed at the main Node web stack, using Toolcraft only as design reference.
- [ ] Preserve the next product slice as dispute/return intake unless implemented later.

### Task 5: Verification

- [ ] Run `pnpm typecheck`.
- [ ] Run `pnpm verify:quick`.
- [ ] Run `pnpm build`.
- [ ] Browser-check the running app at the current local URL.
