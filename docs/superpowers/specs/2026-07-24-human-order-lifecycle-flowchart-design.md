# Human order lifecycle flowchart design

**Task:** `DOC-ORDER-FLOW-01`
**Date:** 2026-07-24
**Artifact:** repository-root `Fluxograma.drawio`

## Purpose

Provide one non-technical map for simulating an order from Store discovery to
every final outcome. Only actions, choices, messages, and states visible to
Customer, Store, Driver, or ADMIN belong on the canvas.

## Approved composition

- One canvas without background panels, sections, swimlanes, or actor columns.
- Main successful order path grows left-to-right.
- A decision branches above or below the point where it occurs. A branch rejoins
  the main path when the same human interaction resumes.
- Distant retries/rejoins use short named continuation cards instead of long
  connectors.
- Customer, Store, Driver, and ADMIN use distinct card colors. Visible system
  states use compact neutral labels, never a fifth actor lane.
- Plain Portuguese labels only. Backend entities, implementation status,
  refactoring notes, gap notes, scenario audit prose, and infrastructure terms
  are absent.
- Text is at least 18 px; decisions and terminal outcomes are visually explicit.

## Horizontal spine

The ordinary path is:

`abrir Loja → montar carrinho → checkout → confirmar pedido → Loja aceitar →
preparar → definir entrega/retirada → coleta → transporte → entrega →
confirmação → pós-venda encerrado`.

The canvas attaches Store refusal/timeout, item amendment, cancellation, payment,
Customer pickup, Driver offer, collection methods, handoff, delivery-attempt
problems, delayed address change, interruption, rescue, damage, unsafe location,
return, communication, support, complaint, refund, correction/re-delivery,
dispute, and ADMIN decision branches at their applicable stage.

## Reuse invariants

- Correction/re-delivery returns to the ordinary Store preparation/collection
  path. It does not receive a parallel delivery tree.
- Rescue changes who supplies the package at pickup; after transfer, it rejoins
  the ordinary transport/delivery path.
- Customer order remains in progress while an accepted remedy is active.
- “Not fulfilled” appears only after a definitive outcome without an active
  remedy.
- Customer sees only useful order status and available actions, not Driver
  incident details.

## Validation

Validate single-page uncompressed XML, unique IDs, valid references, required
actor/action/outcome coverage, deterministic output, no background panels,
zero node overlap, and zero connector intersection with unrelated cards. Inspect
a full rendered overview plus native-scale crops for the ordinary path,
fulfillment exceptions, and post-sale branches.
