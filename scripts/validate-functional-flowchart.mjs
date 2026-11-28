/* global console, process */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const path = resolve(process.cwd(), process.argv[2] ?? 'Fluxograma.drawio')
const xml = readFileSync(path, 'utf8')

function requireCondition(condition, message) {
  if (!condition) throw new Error(message)
}

requireCondition((xml.match(/<diagram\b/g) ?? []).length === 2, 'Expected two Draw.io tabs')
requireCondition(!/flow-panel-|swimlane|lane-header/i.test(xml), 'Background panel or actor lane remains')

const diagramMatches = [...xml.matchAll(/<diagram\s+id="([^"]+)"\s+name="([^"]+)">([\s\S]*?)<\/diagram>/g)]
const expectedDiagramNames = [
  'Ciclo funcional do pedido — horizontal',
  'Ciclo funcional do pedido — vertical',
]
requireCondition(
  diagramMatches.map((match) => match[2]).sort().join('\n') === expectedDiagramNames.sort().join('\n'),
  'Unexpected Draw.io tab names',
)

function parseDiagram(match) {
  const [, id, name, content] = match
  const model = content.match(/<mxGraphModel\b([^>]*)>/)
  requireCondition(model, `Missing graph model in ${name}`)
  const pageWidth = Number(model[1].match(/pageWidth="([^"]+)"/)?.[1])
  const pageHeight = Number(model[1].match(/pageHeight="([^"]+)"/)?.[1])
  const nodes = [...content.matchAll(
    /<mxCell\s+id="([^"]+)"\s+parent="([^"]+)"\s+style="([^"]*)"\s+value="([^"]*)"\s+vertex="1"><mxGeometry\s+x="([^"]+)"\s+y="([^"]+)"\s+width="([^"]+)"\s+height="([^"]+)"\s+as="geometry"\s*\/><\/mxCell>/g,
  )].map((nodeMatch) => ({
    id: nodeMatch[1],
    parent: nodeMatch[2],
    style: nodeMatch[3],
    value: nodeMatch[4],
    x: Number(nodeMatch[5]),
    y: Number(nodeMatch[6]),
    width: Number(nodeMatch[7]),
    height: Number(nodeMatch[8]),
  }))
  const edges = [...content.matchAll(
    /<mxCell\s+id="([^"]+)"\s+edge="1"\s+parent="([^"]+)"\s+source="([^"]+)"\s+target="([^"]+)"\s+style="([^"]*)"\s+value="([^"]*)">/g,
  )].map((edgeMatch) => ({
    id: edgeMatch[1],
    parent: edgeMatch[2],
    source: edgeMatch[3],
    target: edgeMatch[4],
    style: edgeMatch[5],
    value: edgeMatch[6],
  }))
  return { id, name, content, pageWidth, pageHeight, nodes, edges }
}

const diagrams = diagramMatches.map(parseDiagram)
const horizontal = diagrams.find((diagram) => diagram.name.endsWith('horizontal'))
const vertical = diagrams.find((diagram) => diagram.name.endsWith('vertical'))
requireCondition(horizontal && vertical, 'Missing horizontal or vertical tab')

function normalizeCellId(id) {
  return id.replace(/^vertical-/, '')
}

function nodeSemanticSignatures(diagram) {
  return diagram.nodes
    .map((node) => JSON.stringify({
      id: normalizeCellId(node.id),
      style: node.style,
      value: node.value,
    }))
    .sort()
}

function edgeSemanticSignatures(diagram) {
  return diagram.edges
    .map((edge) => JSON.stringify({
      id: normalizeCellId(edge.id),
      source: normalizeCellId(edge.source),
      target: normalizeCellId(edge.target),
      style: edge.style,
      value: edge.value,
    }))
    .sort()
}

requireCondition(
  nodeSemanticSignatures(horizontal).join('\n') === nodeSemanticSignatures(vertical).join('\n'),
  'Horizontal and vertical node semantics differ',
)
requireCondition(
  edgeSemanticSignatures(horizontal).join('\n') === edgeSemanticSignatures(vertical).join('\n'),
  'Horizontal and vertical edge semantics differ',
)

const verticalStart = vertical.nodes.find((node) => normalizeCellId(node.id) === 'order-open-store')
requireCondition(verticalStart, 'Vertical start node missing')
requireCondition(
  verticalStart.x + verticalStart.width / 2 === vertical.pageWidth / 2,
  'Vertical start is not centered',
)
const verticalFunctionalNodes = vertical.nodes.filter((node) =>
  !node.style.startsWith('text;') && !normalizeCellId(node.id).startsWith('order-legend-'))
requireCondition(
  verticalFunctionalNodes.every((node) => node === verticalStart || node.y > verticalStart.y),
  'Vertical start is not the highest functional node',
)

const verticalSpineIds = [
  'order-open-store',
  'order-choose-products',
  'order-cart',
  'order-checkout',
  'order-fulfillment-choice',
  'order-payment-choice',
  'order-confirm-order',
  'order-online-payment',
  'order-order-created',
  'order-store-sees-order',
  'order-store-accepts',
  'order-accepted-state',
  'order-store-prepares',
  'order-ready-state',
  'order-selected-receipt',
  'order-request-delivery',
  'order-dispatch-target',
  'order-driver-offer',
  'order-driver-accepts',
  'order-assigned-state',
  'order-driver-arrives-store',
  'order-order-ready-check',
  'order-pickup-confirmation',
  'order-driver-collects',
  'order-in-route',
  'order-driver-navigates',
  'order-driver-arrives-customer',
  'order-handoff-valid',
  'order-customer-receives',
  'order-delivered',
  'order-post-delivery-problem',
  'order-closed',
]
const verticalSpineY = verticalSpineIds.map((id) => {
  const node = vertical.nodes.find((candidate) => normalizeCellId(candidate.id) === id)
  requireCondition(node, `Missing vertical spine node: ${id}`)
  return node.y + node.height / 2
})
requireCondition(
  verticalSpineY.every((centerY, index) => index === 0 || centerY > verticalSpineY[index - 1]),
  'Ordinary vertical path does not progress downward',
)

const forbiddenVisibleTerms = [
  'FulfillmentTask',
  'DeliveryJob',
  'Assignment',
  'CorrectionRun',
  'RescueRun',
  'OPS-',
  'COBERTURA',
  'GAP',
]
for (const term of forbiddenVisibleTerms) {
  requireCondition(!xml.includes(term), `Technical/audit term remains visible: ${term}`)
}

const requiredHumanFlow = [
  'CLIENTE',
  'LOJA',
  'ENTREGADOR',
  'ADMIN',
  'Abre uma Loja',
  'Adiciona produtos ao carrinho',
  'Escolhe entrega ou retirada',
  'Confirma o pedido',
  'Loja aceita o pedido',
  'Loja prepara o pedido',
  'Entregador aceita a entrega',
  'Entregador coleta o pedido',
  'Cliente recebe o pedido',
  'Pedido entregue',
  'Solicita cancelamento',
  'Propõe alteração de itens',
  'Cliente ausente',
  'Endereço incorreto',
  'Pagamento recusado',
  'Local inseguro',
  'Não pode continuar',
  'Solicita resgate',
  'Registra avaria',
  'Reentrega: Cliente vê “Em andamento” e retoma em “Loja prepara o pedido”',
  'Cliente vê somente o estado útil: “Em andamento” ou resultado final',
  'Abre reclamação',
  'Reembolso',
  'Reentrega',
  'Confirma devolução',
  'Encerra atendimento',
]
for (const label of requiredHumanFlow) {
  requireCondition(xml.includes(label), `Missing human-visible flow label: ${label}`)
}

const cellIds = [...xml.matchAll(/<mxCell\s+id="([^"]+)"/g)].map((match) => match[1])
const uniqueIds = new Set(cellIds)
requireCondition(cellIds.length === uniqueIds.size, 'Duplicate mxCell id')

const edges = [...xml.matchAll(/<mxCell\s+id="([^"]+)"\s+edge="1"\s+parent="[^"]+"\s+source="([^"]+)"\s+target="([^"]+)"/g)]
for (const [, edgeId, source, target] of edges) {
  requireCondition(uniqueIds.has(source), `Unknown edge source ${source} on ${edgeId}`)
  requireCondition(uniqueIds.has(target), `Unknown edge target ${target} on ${edgeId}`)
}

console.log(JSON.stringify({
  path,
  diagrams: diagrams.length,
  diagramNames: diagrams.map((diagram) => diagram.name),
  cells: cellIds.length,
  edges: edges.length,
  nodesPerTab: horizontal.nodes.length,
  edgesPerTab: horizontal.edges.length,
  requiredLabels: requiredHumanFlow.length,
  forbiddenTerms: forbiddenVisibleTerms.length,
  semanticTabsEquivalent: true,
  verticalStartCentered: true,
  verticalSpineDescending: true,
}, null, 2))
