# Human Order Lifecycle Flowchart Implementation Plan

> **For agentic workers:** Execute inline. Repository policy forbids subagents.
> Track all work in `DOC-ORDER-FLOW-01`.

**Goal:** Replace `Fluxograma.drawio` with one unframed, non-technical,
left-to-right map of every human-visible order lifecycle.

**Architecture:** Define UI-visible nodes and connections as data in the existing
Node.js generator. Position a horizontal successful-order spine first, attach
bounded branch clusters above/below their lifecycle anchor, and convert distant
rejoins to named continuation cards. Draw.io XML and SVG preview share identical
geometry and routing.

**Tech Stack:** Node.js ESM, uncompressed Draw.io XML, SVG preview, `xmllint`,
`rsvg-convert`.

## Global Constraints

- One canvas; no background panels, swimlanes, or actor columns.
- Only Customer, Store, Driver, and ADMIN UI actions plus visible state labels.
- No backend entity names, infrastructure, refactoring notes, or audit prose.
- Ordinary path left-to-right; branches attach where applicable.
- Re-delivery and rescue rejoin common fulfillment.
- Body text ≥18 px; connectors never cross unrelated cards.

### Task 1: Confirm UI coverage

- [x] Inventory order-affecting Customer, Store, Driver, and ADMIN screens and
      actions.
- [x] Reconcile inventory with previous full-map order scenarios and approved OPS
      behavior.

### Task 2: Replace semantic model and layout

**Files:**
- Modify: `scripts/generate-functional-flowchart.mjs`
- Create: `scripts/validate-functional-flowchart.mjs`
- Modify: `Fluxograma.drawio`

- [x] Define ordinary order spine and all human decision branches.
- [x] Implement actor-colored cards, neutral visible-state labels, terminal
      outcomes, and continuation cards.
- [x] Place branch clusters above/below anchors without background panels.
- [x] Route orthogonal connectors and assert zero node/connector intersections.

### Task 3: Verify and close

**Files:**
- Modify: `docs/tasks.md`

- [x] Run syntax, lint, generation, deterministic-hash, XML, coverage, geometry,
      reference, render, and whitespace gates.
- [x] Inspect full canvas plus native-scale ordinary, exception, and post-sale
      crops.
- [x] Record objective evidence and mark `DOC-ORDER-FLOW-01` `DONE`.
