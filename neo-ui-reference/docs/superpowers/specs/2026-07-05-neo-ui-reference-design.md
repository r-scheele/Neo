# Neo UI Reference Design

## Goal

Turn the generated Toolcraft starter into a Neo UI reference app that displays the imagegen boards and turns them into an implementation guide for the main Neo MVP.

## Product Behavior

- Render a still product-output canvas with one selected Neo reference board.
- Let the user switch between board groups: commerce flow, support flow, responsive/group-deal flow, and component states.
- Let the user choose a page focus and an interaction state so the canvas summarizes implementation guidance without making the main Neo web app a marketplace.
- Keep WhatsApp-native commerce, Nigerian copy tone, trust, payment confidence, delivery clarity, and support as the visual priorities.
- Expose standard Toolcraft PNG export controls for sharing the reference board.

## Architecture

- Keep Toolcraft as the shell through `defineToolcraft` and `ToolcraftApp`.
- Use schema controls for board, page focus, state focus, background, image export, and sticky export action.
- Put only product output in `canvasContent`; the renderer is a DOM/SVG-style reference board, not app UI.
- Use no layers and no timeline because this is a single still reference output.

## Renderer Technique Decision Matrix

- sourceRepresentation: `mixed`; coded React/DOM data plus imagegen board references.
- productRepresentation: `mixed`; text-output and vector-output UI composition with supporting reference-board media.
- previewRenderer: `dom`; the generated phase UI code should be readable and portable into Neo web pages.
- exportRenderer: `canvas-2d`; export/copy uses a compact PNG summary of the selected coded reference.
- rendererWorkload: `simple-composition`; low-count UI cards, text, status pills, and one reference image.
- rendererStrategy: `dom`; DOM preserves reference-runtime code and product-quality export behavior for phase implementation better than raster-only output.
- whyNotAlternativeStrategies: SVG adds translation without improving the phase code handoff; Canvas-only hides reusable UI structure; WebGL/WebGPU are unnecessary for this low-count reference workload.
- fidelityRisks: PNG export is a summary, not a pixel-identical screenshot.
- performanceRisks: high-resolution image export is the only workload-sensitive path.

## Renderer Layer Inventory

- product-foreground / `coded-ui-reference`: DOM geometry and text, selector `[data-toolcraft-product-output]`, included in export.
- product-foreground / `source-board-reference`: DOM composite image reference, selector `.neo-ref-guide img`, included in export.
- export-composite / `export-composite`: Canvas 2D export pass, included in export.

## Render Pipeline Inventory

- pass `dom-reference`: `text-layout`, runs on main, outputs preview, cacheKey `reference.page`, `reference.state`, `reference.scale`, `appearance.background`, `export.includeBackground`.
- pass `export-canvas`: `export`, runs export-only, outputs export bytes from reference state, background, format, and resolution.
- control-change invalidates `dom-reference`; control-drag invalidates `dom-reference`; export invalidates `export-canvas`.
- viewport-zoom and viewport-drag must not invalidate `dom-reference` or `export-canvas`; the runtime viewport handles those interactions.

## Verification

Verification tier: Tier 4.
Reason: the neutral starter becomes a first working product app with schema, renderer, acceptance metadata, worklog, docs, and browser verification.
Run: `pnpm verify:final`, browser visual check, performance checkpoint fallback if agent-browser performance is unavailable.
Skip: native mobile and live commerce implementation; this app only documents UI direction.
