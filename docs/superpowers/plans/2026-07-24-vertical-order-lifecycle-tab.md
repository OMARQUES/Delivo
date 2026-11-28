# Vertical Order Lifecycle Tab Implementation Plan

> **For agentic workers:** Execute inline. Repository policy forbids subagents.
> Track all work in `DOC-ORDER-FLOW-VERTICAL-01`.

**Goal:** Preserve the existing horizontal order lifecycle and add a
semantically identical top-to-bottom Draw.io tab.

**Architecture:** Keep one semantic node/edge definition in the existing
generator. Render it through the current horizontal layout and a deterministic
vertical projection, then serialize both layouts into one Draw.io file. Extend
the independent validator to compare per-tab semantic signatures and enforce the
vertical start/layout invariants.

**Tech Stack:** Node.js ESM, uncompressed Draw.io XML, SVG preview,
`xmllint`, `rsvg-convert`.

## Global Constraints

- No subagents.
- Keep the current horizontal diagram unchanged.
- Exactly two tabs; both use one functional graph.
- `Abre uma Loja` is the highest functional node and centered in the vertical
  tab.
- Complete coverage; no compacting, grouping, or omitted branch.
- Body text remains at least 18 px.
- No background panels, actor columns, technical model names, or audit notes.
- Zero node overlap and zero connector/card intersection in both layouts.

---

### Task 1: Add failing two-tab and equivalence gates

**Files:**
- Modify: `scripts/validate-functional-flowchart.mjs`

**Interfaces:**
- Consumes: uncompressed Draw.io XML at `process.argv[2]`.
- Produces: validation of diagram names, semantic equality, vertical start, IDs,
  references, and existing coverage rules.

- [x] Parse each `<diagram>` and require exactly:
      `Ciclo funcional do pedido — horizontal` and
      `Ciclo funcional do pedido — vertical`.
- [x] Normalize tab prefixes from node/edge cell IDs and compare node labels,
      styles, geometry-independent kinds/actors, and edge source/target pairs.
- [x] Require the vertical `open-store` node center to equal the canvas center,
      and require its top coordinate to be lower than no other functional node.
- [x] Run `node scripts/validate-functional-flowchart.mjs Fluxograma.drawio`.
      Expected RED: `Expected two Draw.io tabs`.

### Task 2: Separate semantic graph from diagram serialization

**Files:**
- Modify: `scripts/generate-functional-flowchart.mjs`

**Interfaces:**
- Produces:
  - `renderDiagram({ id, name, width, height, nodes, edges, prefix })`
  - horizontal layout from the existing node and edge geometry
  - stable tab-prefixed Draw.io cell IDs.

- [x] Snapshot the current horizontal diagram model hash before refactoring.
- [x] Move single-diagram XML construction into `renderDiagram(...)` without
      changing horizontal nodes, styles, edge labels, waypoints, or bounds.
- [x] Rename the existing tab to `Ciclo funcional do pedido — horizontal`.
- [x] Generate only the horizontal tab and compare its normalized diagram-model
      hash to the snapshot.
- [x] Run syntax, lint, XML, geometry, and current coverage gates.

### Task 3: Project and render the vertical layout

**Files:**
- Modify: `scripts/generate-functional-flowchart.mjs`
- Modify: `Fluxograma.drawio`

**Interfaces:**
- Produces:
  - `projectVerticalLayout(nodes, edges)`
  - `{ width, height, nodes, edges }` for the vertical tab.

- [x] Project non-decorative node centers: old Y controls left/right position;
      old X provides initial downward order.
- [x] Pin `open-store` to the vertical canvas center and first functional row.
- [x] Relax edge target rows monotonically so every connected target is below
      its source by the minimum safe vertical gap.
- [x] Place title, guidance, legends, and stage headings at or below their
      related functional rows, never above `open-store`.
- [x] Rebuild orthogonal endpoints and waypoints for projected edges.
- [x] Run generator geometry checks independently for both layouts; adjust
      deterministic branch corridors until both report zero overlap and zero
      connector/card intersection.
- [x] Serialize both diagrams under one `<mxfile>`.
- [x] Run the validator. Expected GREEN with two equivalent tabs.

### Task 4: Render, inspect, and close the ledger

**Files:**
- Modify: `docs/tasks.md`
- Modify: this plan

**Interfaces:**
- Consumes: final generator and Draw.io artifact.
- Produces: objective verification evidence for
  `DOC-ORDER-FLOW-VERTICAL-01`.

- [x] Run `node --check` for both scripts and focused ESLint.
- [x] Generate twice and compare Draw.io and per-tab SVG hashes.
- [x] Run `xmllint --noout Fluxograma.drawio` and independent per-tab
      ID/reference/equivalence inspection.
- [x] Render and inspect full vertical overview plus native-scale start,
      ordinary path, exceptions, and post-sale crops.
- [x] Run focused whitespace checks for all task files.
- [x] Record tab/node/edge counts, geometry results, hashes, visual inspection,
      and unchanged-product scope in `docs/tasks.md`.
- [x] Mark all plan steps complete and set `DOC-ORDER-FLOW-VERTICAL-01` to
      `DONE` only after every gate passes.
