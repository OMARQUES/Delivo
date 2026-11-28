# Vertical order lifecycle tab design

**Task:** `DOC-ORDER-FLOW-VERTICAL-01`
**Date:** 2026-07-24
**Artifact:** repository-root `Fluxograma.drawio`

## Purpose

Add a second reading of the complete order lifecycle for people who find a
descending decision tree easier than a horizontal timeline. The approved
horizontal tab remains available and unchanged.

## Content model

Both tabs render one shared functional graph. A functional node has one stable
raw ID, label, actor, kind, tone, and semantic connections. Layout-specific
coordinates, dimensions, headings, edge waypoints, and canvas bounds are applied
only during rendering.

This prevents the vertical view from becoming a copied workflow that can drift
when an order rule changes.

## Vertical composition

- Tab name: `Ciclo funcional do pedido — vertical`.
- `Abre uma Loja` is the only functional card on the first row. Its center
  matches the horizontal center of the vertical canvas.
- The ordinary successful path progresses downward through the center.
- Branches use the horizontal map's relative vertical position as their initial
  left/right placement: branches formerly above the spine open left; branches
  formerly below open right.
- Every connected target is placed below its source. A monotonic rank pass adds
  vertical distance when the transposed source and target would otherwise share
  a row or reverse direction.
- Remote returns continue using named continuation cards; no long connector is
  added solely to make the second layout literal.
- Title, reading guidance, legends, and stage headings remain present but never
  occupy a row above the first functional card.
- No background panels, swimlanes, or actor columns are introduced.

## Shared invariants

- The horizontal tab retains its existing semantic cells, geometry, routing,
  styles, and visible text.
- Both tabs contain the same functional node IDs, labels, actors, kinds, tones,
  and source/target edge pairs. Draw.io cell IDs receive a tab-specific prefix
  only because IDs must be unique within the file.
- Actor colors and body text remain unchanged.
- Re-delivery returns to ordinary Store preparation, collection, and delivery.
- Rescue changes custody through transfer, then returns to the ordinary route.
- Avaria keeps the Customer in `Em andamento` only while Reentrega is active;
  otherwise the Customer sees a useful final result, not Driver incident detail.

## Routing and bounds

The vertical projection works from node centers, preserves readable card
dimensions, maps horizontal direction to downward direction, and regenerates
orthogonal edge endpoints and waypoints. Layout checks run independently per
tab:

- every node is inside its canvas;
- no non-decorative nodes overlap;
- no connector intersects an unrelated non-decorative card;
- every connector is orthogonal;
- `Abre uma Loja` is horizontally centered and higher than all other functional
  nodes.

Canvas height is derived deterministically from the lowest projected node plus
margin. Canvas width is fixed by the transposed branch spread plus safe margins.

## Validation

The independent validator requires exactly two diagrams with the approved
names. It compares normalized semantic signatures across tabs, validates unique
file-wide cell IDs and edge references, confirms the vertical start rule, and
retains the existing functional coverage and forbidden-term gates.

Verification renders:

- the complete two-tab Draw.io file;
- full vertical overview;
- native-scale start and ordinary path;
- native-scale fulfillment exceptions;
- native-scale post-sale branches.

No application, database, provider, deployment, or environment behavior changes.
