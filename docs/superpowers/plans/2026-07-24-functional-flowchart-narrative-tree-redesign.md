# Functional Flowchart Narrative-Tree Redesign Implementation Plan

> **For agentic workers:** Execute inline. Repository policy forbids subagents.
> Track progress in `DOC-FLOW-01`.

**Goal:** Rebuild `Fluxograma.drawio` as one non-technical, top-down narrative
canvas without actor swimlanes or connectors crossing cards, preserving complete
functional and OPS target coverage.

**Architecture:** Keep scenario definitions in the existing Node.js generator,
but separate semantic collection from layout/rendering. Assign every scenario to
its functional domain from existing section ranges, calculate domain-local
levels and branch order from graph connections, render actor badges on cards,
replace cross-domain edges with named continuation portals, and emit explicit
orthogonal waypoints through reserved gaps. Generate Draw.io XML and SVG preview
from the same geometry.

**Tech Stack:** Node.js ESM, uncompressed Draw.io XML, SVG preview, `xmllint`,
`rsvg-convert`.

## Global Constraints

- One canvas; no actor columns.
- Preserve all 276 stable scenario IDs and existing functional meaning.
- No product, API, DB, provider, deployment, secret, backup, or environment-file
  changes.
- Body text ≥18 px; edge labels ≥15 px; domain headers ≥24 px.
- Zero node overlap and zero connector intersection with unrelated cards.
- Cross-domain movement uses named portals, never long lines.

---

### Task 1: Reconcile documentation

**Files:**
- Modify: `docs/tasks.md`
- Modify: `docs/superpowers/specs/2026-07-24-complete-functional-lifecycle-flowchart-design.md`
- Create: `docs/superpowers/plans/2026-07-24-functional-flowchart-narrative-tree-redesign.md`

- [x] Reopen `DOC-FLOW-01` and record approved design.
- [x] Replace swimlane requirements with domain trees, actor badges, portals,
      empty connector corridors, and intersection validation.

### Task 2: Refactor generator around semantic graph

**Files:**
- Modify: `scripts/generate-functional-flowchart.mjs`

- [x] Collect nodes and edges before producing XML.
- [x] Assign nodes to domains using current functional section ranges.
- [x] Lay out domain-local graph levels with generous vertical gaps and
      graph-derived horizontal branch ordering.
- [x] Render actor identity on each card; keep lifecycle status in border/badge.
- [x] Convert cross-domain references into local named continuation portals.
- [x] Emit explicit orthogonal waypoints shared by Draw.io and SVG preview.

### Task 3: Add layout gates and regenerate artifact

**Files:**
- Modify: `scripts/generate-functional-flowchart.mjs`
- Modify: `Fluxograma.drawio`

- [x] Assert one page, unique IDs/scenarios, valid references, required content,
      in-bounds geometry, zero node overlap, and zero unrelated edge/card
      intersections.
- [x] Generate `Fluxograma.drawio` and inspection SVG.
- [x] Verify deterministic output by comparing two fresh hashes.

### Task 4: Inspect and close ledger

**Files:**
- Modify: `docs/tasks.md`

- [x] Run `node --check scripts/generate-functional-flowchart.mjs`.
- [x] Run generator gates and `xmllint --noout Fluxograma.drawio`.
- [x] Confirm exactly one Draw.io `diagram` and 276 unique scenarios.
- [x] Render full overview plus native-scale representative crops; inspect text,
      branches, portals, actor transitions, and connector clearance.
- [x] Run focused `git diff --check`.
- [x] Record fresh evidence and mark `DOC-FLOW-01` `DONE`.
