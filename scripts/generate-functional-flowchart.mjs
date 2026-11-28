/* global console, process */

import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const outputPath = resolve(process.cwd(), 'Fluxograma.drawio')
const previewPath = process.env.FLOWCHART_PREVIEW_PATH
const verticalPreviewPath = process.env.FLOWCHART_VERTICAL_PREVIEW_PATH
const WIDTH = 39200
const HEIGHT = 10600
const VERTICAL_WIDTH = 23000
const BODY_FONT = 18
const EDGE_FONT = 15

const actors = {
  customer: { label: 'CLIENTE', fill: '#EAF2FF', stroke: '#2563EB', text: '#173B76' },
  store: { label: 'LOJA', fill: '#FFF3D6', stroke: '#B7791F', text: '#704300' },
  driver: { label: 'ENTREGADOR', fill: '#E5F8EC', stroke: '#21834A', text: '#14532D' },
  admin: { label: 'ADMIN', fill: '#F3E9FF', stroke: '#7C3AED', text: '#4C1D95' },
}

const tones = {
  neutral: { fill: '#F8FAFC', stroke: '#52606D', text: '#1F2937' },
  success: { fill: '#ECFDF3', stroke: '#15803D', text: '#14532D' },
  warning: { fill: '#FFF7E6', stroke: '#D97706', text: '#713F12' },
  danger: { fill: '#FFF0F0', stroke: '#C62828', text: '#7F1D1D' },
  info: { fill: '#EFF6FF', stroke: '#2563EB', text: '#1E3A8A' },
}

const nodes = []
const edges = []
const nodeByRaw = new Map()

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function cellId(raw) {
  return `order-${raw.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
}

function addNode({
  id,
  x,
  y,
  label,
  actor = null,
  kind = 'action',
  tone = 'neutral',
  width = kind === 'decision' ? 500 : kind === 'terminal' ? 500 : 540,
  height = kind === 'decision' ? 220 : kind === 'heading' ? 64 : kind === 'legend' ? 62 : 132,
  fontSize = kind === 'heading' ? 26 : BODY_FONT,
}) {
  if (nodeByRaw.has(id)) throw new Error(`Duplicate node: ${id}`)
  const node = {
    id: cellId(id),
    rawId: id,
    x,
    y,
    width,
    height,
    label,
    actor,
    kind,
    tone,
    fontSize,
  }
  nodes.push(node)
  nodeByRaw.set(id, node)
  return id
}

function anchor(node, side) {
  if (side === 'left') return { x: node.x, y: node.y + node.height / 2 }
  if (side === 'right') return { x: node.x + node.width, y: node.y + node.height / 2 }
  if (side === 'top') return { x: node.x + node.width / 2, y: node.y }
  return { x: node.x + node.width / 2, y: node.y + node.height }
}

function defaultSides(source, target) {
  const dx = target.x + target.width / 2 - (source.x + source.width / 2)
  const dy = target.y + target.height / 2 - (source.y + source.height / 2)
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? ['right', 'left'] : ['left', 'right']
  }
  return dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom']
}

function addEdge(sourceRaw, targetRaw, label = '', options = {}) {
  const source = nodeByRaw.get(sourceRaw)
  const target = nodeByRaw.get(targetRaw)
  if (!source || !target) throw new Error(`Unknown edge: ${sourceRaw} -> ${targetRaw}`)
  const [defaultFrom, defaultTo] = defaultSides(source, target)
  const from = options.from ?? defaultFrom
  const to = options.to ?? defaultTo
  const start = anchor(source, from)
  const end = anchor(target, to)
  let via = options.via ?? []
  if (!options.via && start.x !== end.x && start.y !== end.y) {
    if (from === 'left' || from === 'right') {
      const middleX = Math.round((start.x + end.x) / 2)
      via = [{ x: middleX, y: start.y }, { x: middleX, y: end.y }]
    } else {
      const middleY = Math.round((start.y + end.y) / 2)
      via = [{ x: start.x, y: middleY }, { x: end.x, y: middleY }]
    }
  }
  edges.push({
    id: cellId(`edge-${edges.length + 1}-${sourceRaw}-${targetRaw}`),
    source,
    target,
    sourceRaw,
    targetRaw,
    label,
    points: [start, ...via, end],
    dashed: Boolean(options.dashed),
    color: options.color ?? '#4B5F6B',
  })
}

function addHorizontalSequence(ids, labels = []) {
  for (let index = 0; index < ids.length - 1; index += 1) {
    addEdge(ids[index], ids[index + 1], labels[index] ?? '')
  }
}

// Title, reading guide, and actor legend. No background container.
addNode({
  id: 'title',
  x: 220,
  y: 70,
  width: 3350,
  height: 90,
  kind: 'heading',
  fontSize: 32,
  label: 'Ciclo funcional completo do pedido',
})
addNode({
  id: 'subtitle',
  x: 3700,
  y: 82,
  width: 5200,
  height: 70,
  kind: 'heading',
  fontSize: 20,
  label: 'Leia da esquerda para a direita. Ramos sobem ou descem no momento em que a pessoa pode agir.',
})
for (const [index, actor] of ['customer', 'store', 'driver', 'admin'].entries()) {
  addNode({
    id: `legend-${actor}`,
    x: 220 + index * 620,
    y: 210,
    width: 540,
    height: 64,
    kind: 'legend',
    actor,
    label: actors[actor].label,
  })
}
addNode({
  id: 'legend-state',
  x: 2750,
  y: 210,
  width: 760,
  height: 64,
  kind: 'state',
  label: 'Cinza = estado ou resultado visível',
})
addNode({
  id: 'legend-continuation',
  x: 3650,
  y: 190,
  width: 1100,
  height: 100,
  kind: 'continuation',
  label: '“Retoma em…” evita repetir o mesmo caminho',
})

// Cross-cutting conversations and support.
addNode({ id: 'during-order', x: 7900, y: 340, width: 1600, kind: 'heading', label: 'Durante etapas permitidas do pedido' })
addNode({ id: 'open-conversations', x: 9600, y: 320, actor: 'customer', label: 'Abre Conversas do pedido' })
addNode({ id: 'choose-channel', x: 10250, y: 320, actor: 'customer', kind: 'decision', label: 'Com quem precisa falar?' })
addNode({ id: 'customer-store-chat', x: 10950, y: 180, actor: 'customer', label: 'Cliente conversa com a Loja' })
addNode({ id: 'customer-driver-chat', x: 10950, y: 500, actor: 'customer', label: 'Cliente conversa com o entregador atual' })
addNode({ id: 'store-driver-chat', x: 11600, y: 320, actor: 'store', label: 'Loja conversa com o entregador atual' })
addNode({ id: 'open-support', x: 12250, y: 320, actor: 'customer', label: 'Participante abre atendimento com motivo e descrição' })
addNode({ id: 'admin-support', x: 12900, y: 320, actor: 'admin', label: 'Encerra atendimento após responder e registrar resolução' })
addNode({ id: 'support-closed', x: 13550, y: 320, kind: 'state', tone: 'success', label: 'Atendimento encerrado; pedido continua no estado correto' })
addEdge('open-conversations', 'choose-channel')
addEdge('choose-channel', 'customer-store-chat', 'Cliente/Loja')
addEdge('choose-channel', 'customer-driver-chat', 'Cliente/entregador')
addEdge('customer-store-chat', 'open-support', '', {
  from: 'top',
  to: 'top',
  via: [{ x: 11220, y: 140 }, { x: 12520, y: 140 }],
})
addEdge('customer-driver-chat', 'open-support', '', {
  from: 'top',
  to: 'bottom',
  via: [{ x: 11220, y: 475 }, { x: 12520, y: 475 }],
})
addEdge('store-driver-chat', 'open-support')
addHorizontalSequence(['open-support', 'admin-support', 'support-closed'])

// Stage headings above the central spine.
addNode({ id: 'heading-shop', x: 300, y: 3550, width: 4100, kind: 'heading', label: '1. Escolha e compra' })
addNode({ id: 'heading-store', x: 5700, y: 3550, width: 3000, kind: 'heading', label: '2. Loja prepara' })
addNode({ id: 'heading-delivery', x: 9300, y: 3550, width: 7200, kind: 'heading', label: '3. Coleta e entrega comum' })
addNode({ id: 'heading-postsale', x: 17400, y: 3550, width: 3600, kind: 'heading', label: '4. Confirmação e pós-venda' })

// Main successful order spine.
const mainNodes = [
  ['open-store', 300, 'Abre uma Loja', 'customer', 'action'],
  ['choose-products', 950, 'Escolhe produtos, opções e quantidades', 'customer', 'action'],
  ['cart', 1600, 'Adiciona produtos ao carrinho', 'customer', 'action'],
  ['checkout', 2250, 'Abre checkout e confere itens e valores', 'customer', 'action'],
  ['fulfillment-choice', 2900, 'Escolhe entrega ou retirada', 'customer', 'action'],
  ['payment-choice', 3550, 'Escolhe dinheiro, maquininha, PIX ou cartão online', 'customer', 'action'],
  ['confirm-order', 4200, 'Confirma o pedido', 'customer', 'action'],
  ['online-payment', 4850, 'Pagamento online?', 'customer', 'decision'],
  ['order-created', 5500, 'Pedido confirmado e visível para Cliente e Loja', null, 'state'],
  ['store-sees-order', 6150, 'Loja abre o novo pedido', 'store', 'action'],
  ['store-accepts', 6800, 'Loja aceita o pedido?', 'store', 'decision'],
  ['accepted-state', 7450, 'Pedido aceito', null, 'state'],
  ['store-prepares', 8100, 'Loja prepara o pedido', 'store', 'action'],
  ['ready-state', 8750, 'Loja marca pedido como pronto', 'store', 'action'],
  ['selected-receipt', 9400, 'Forma escolhida pelo Cliente?', 'customer', 'decision'],
  ['request-delivery', 10050, 'Loja solicita entrega', 'store', 'action'],
  ['dispatch-target', 10700, 'Loja escolhe pool geral, entregador próprio ou específico', 'store', 'action'],
  ['driver-offer', 11350, 'Entregador vê oferta, rota, valor e forma de pagamento', 'driver', 'action'],
  ['driver-accepts', 12000, 'Entregador aceita a entrega?', 'driver', 'decision'],
  ['assigned-state', 12650, 'Entrega atribuída ao entregador que aceitou', null, 'state'],
  ['driver-arrives-store', 13300, 'Entregador registra chegada na Loja', 'driver', 'action'],
  ['order-ready-check', 13950, 'Pedido está pronto para coleta?', 'store', 'decision'],
  ['pickup-confirmation', 14600, 'Como a coleta será confirmada?', 'store', 'decision'],
  ['driver-collects', 15250, 'Entregador coleta o pedido', 'driver', 'action'],
  ['in-route', 15900, 'Pedido em rota; Cliente vê “Em andamento”', null, 'state'],
  ['driver-navigates', 16550, 'Entregador segue para o endereço do Cliente', 'driver', 'action'],
  ['driver-arrives-customer', 17200, 'Entregador registra chegada ao Cliente', 'driver', 'action'],
  ['handoff-valid', 17850, 'Código ou confirmação de recebimento válidos?', 'customer', 'decision'],
  ['customer-receives', 18500, 'Cliente recebe o pedido', 'customer', 'action'],
  ['delivered', 19150, 'Pedido entregue', null, 'terminal'],
  ['post-delivery-problem', 19800, 'Cliente percebe algum problema?', 'customer', 'decision'],
  ['closed', 20450, 'Não: pedido encerrado sem pendências', null, 'terminal'],
]
for (const [id, x, label, actor, kind] of mainNodes) {
  addNode({
    id,
    x,
    y: 3900,
    label,
    actor,
    kind,
    tone: kind === 'terminal' ? 'success' : kind === 'state' ? 'info' : 'neutral',
  })
}
const mainIds = mainNodes.map(([id]) => id)
const mainLabels = Array(mainIds.length - 1).fill('')
mainLabels[7] = 'Não: dinheiro/maquininha'
mainLabels[10] = 'Sim'
mainLabels[13] = 'Entrega'
mainLabels[18] = 'Sim'
mainLabels[20] = 'Sim'
mainLabels[21] = 'Sem confirmação adicional'
mainLabels[27] = 'Sim'
mainLabels[30] = 'Não'
addHorizontalSequence(mainIds, mainLabels)

// Browsing/cart and checkout branches.
addNode({ id: 'store-closed', x: 300, y: 4700, kind: 'state', tone: 'warning', label: 'Loja fechada: catálogo visível; compra bloqueada' })
addNode({ id: 'choose-other-store', x: 950, y: 4700, actor: 'customer', label: 'Escolhe outra Loja ou volta depois' })
addEdge('open-store', 'store-closed', 'Fechada')
addEdge('store-closed', 'choose-other-store')

addNode({ id: 'other-store-cart', x: 1600, y: 2700, actor: 'customer', kind: 'decision', label: 'Já existe carrinho de outra Loja?' })
addNode({ id: 'replace-cart', x: 2250, y: 2700, actor: 'customer', label: 'Confirma substituir o carrinho anterior' })
addNode({ id: 'keep-cart', x: 2250, y: 3200, kind: 'continuation', label: 'Não substitui: permanece no carrinho anterior' })
addEdge('cart', 'other-store-cart', '', { from: 'top', to: 'bottom' })
addEdge('other-store-cart', 'replace-cart', 'Sim')
addEdge('other-store-cart', 'keep-cart', 'Não')
addNode({ id: 'resume-cart', x: 2900, y: 2700, kind: 'continuation', label: 'Retoma em “Abre checkout”' })
addEdge('replace-cart', 'resume-cart')

addNode({ id: 'delivery-address', x: 2250, y: 1600, actor: 'customer', label: 'Para entrega, escolhe ou cadastra endereço no mapa' })
addNode({ id: 'contact-choice', x: 2900, y: 1050, actor: 'customer', kind: 'decision', label: 'Deseja salvar telefone de contato?' })
addNode({ id: 'save-contact', x: 3550, y: 900, actor: 'customer', label: 'Salva telefone e continua' })
addNode({ id: 'skip-contact', x: 3550, y: 1250, actor: 'customer', label: 'Continua sem informar telefone' })
addNode({ id: 'quote-valid', x: 2900, y: 1800, actor: 'customer', kind: 'decision', label: 'Endereço, itens e valores estão válidos?' })
addNode({ id: 'fix-checkout', x: 3550, y: 1800, actor: 'customer', label: 'Corrige endereço, itens ou quantidades' })
addNode({ id: 'resume-payment', x: 4200, y: 1800, kind: 'continuation', label: 'Retoma em “Escolhe pagamento”' })
addEdge('fulfillment-choice', 'delivery-address', 'Entrega', {
  from: 'top',
  to: 'bottom',
  via: [
    { x: 3170, y: 3500 },
    { x: 2170, y: 3500 },
    { x: 2170, y: 1800 },
    { x: 2520, y: 1800 },
  ],
})
addEdge('delivery-address', 'quote-valid')
addEdge('delivery-address', 'contact-choice', 'Opcional', { from: 'top', to: 'bottom' })
addEdge('contact-choice', 'save-contact', 'Sim')
addEdge('contact-choice', 'skip-contact', 'Não')
addEdge('quote-valid', 'fix-checkout', 'Não')
addEdge('fix-checkout', 'resume-payment')

// Online payment branch.
addNode({ id: 'await-online-payment', x: 4850, y: 1500, kind: 'state', tone: 'info', label: 'Aguardando pagamento online' })
addNode({ id: 'customer-pays-online', x: 5500, y: 1500, actor: 'customer', label: 'Paga PIX ou conclui cartão online' })
addNode({ id: 'payment-approved', x: 6150, y: 1500, kind: 'decision', label: 'Pagamento aprovado?' })
addNode({ id: 'resume-created', x: 6800, y: 1200, kind: 'continuation', label: 'Sim: retoma em “Pedido confirmado”' })
addNode({ id: 'payment-rejected', x: 6800, y: 1850, kind: 'state', tone: 'danger', label: 'Pagamento recusado ou tentativa expirada' })
addNode({ id: 'retry-payment', x: 7450, y: 1850, actor: 'customer', kind: 'decision', label: 'Tentar outro pagamento?' })
addNode({ id: 'retry-payment-portal', x: 8100, y: 1500, kind: 'continuation', label: 'Sim: retoma em “Escolhe pagamento”' })
addNode({ id: 'cancel-payment', x: 8100, y: 2200, actor: 'customer', label: 'Cancela pagamento e pedido' })
addNode({ id: 'cancelled-payment-result', x: 8750, y: 2200, kind: 'terminal', tone: 'danger', label: 'Cancelado: não cobrado, estornado ou em análise' })
addEdge('online-payment', 'await-online-payment', 'Sim', { from: 'top', to: 'bottom' })
addHorizontalSequence(['await-online-payment', 'customer-pays-online', 'payment-approved'])
addEdge('payment-approved', 'resume-created', 'Sim')
addEdge('payment-approved', 'payment-rejected', 'Não')
addEdge('payment-rejected', 'retry-payment')
addEdge('retry-payment', 'retry-payment-portal', 'Sim')
addEdge('retry-payment', 'cancel-payment', 'Não')
addEdge('cancel-payment', 'cancelled-payment-result')

// Store acceptance, cancellation, and amendment.
addNode({ id: 'store-rejects', x: 7450, y: 3050, actor: 'store', label: 'Loja recusa o pedido e informa motivo' })
addNode({ id: 'store-timeout', x: 7450, y: 3400, kind: 'state', tone: 'warning', label: 'Loja não responde dentro do prazo visível' })
addNode({ id: 'cancelled-before-prep', x: 8100, y: 3050, kind: 'terminal', tone: 'danger', label: 'Pedido cancelado; Cliente vê resultado do pagamento' })
addEdge('store-accepts', 'store-rejects', 'Não', { from: 'top', to: 'left', via: [{ x: 7050, y: 3116 }, { x: 7450, y: 3116 }] })
addEdge('store-accepts', 'store-timeout', 'Sem resposta', { from: 'top', to: 'left', via: [{ x: 7050, y: 3466 }, { x: 7450, y: 3466 }] })
addEdge('store-rejects', 'cancelled-before-prep')
addEdge('store-timeout', 'cancelled-before-prep', '', { from: 'right', to: 'bottom', via: [{ x: 8350, y: 3466 }] })

addNode({ id: 'customer-cancel-request', x: 6800, y: 650, actor: 'customer', label: 'Solicita cancelamento durante o preparo' })
addNode({ id: 'store-cancel-decision', x: 7450, y: 650, actor: 'store', kind: 'decision', label: 'Loja aprova o cancelamento?' })
addNode({ id: 'cancel-approved', x: 8100, y: 500, kind: 'terminal', tone: 'danger', label: 'Sim: pedido cancelado e pagamento resolvido' })
addNode({ id: 'cancel-denied', x: 8100, y: 850, kind: 'continuation', label: 'Não: retoma em “Loja prepara o pedido”' })
addNode({ id: 'store-cancels', x: 8750, y: 650, actor: 'store', label: 'Loja também pode cancelar com motivo permitido' })
addNode({ id: 'store-cancelled', x: 9400, y: 650, kind: 'terminal', tone: 'danger', label: 'Pedido cancelado e Cliente informado' })
addEdge('accepted-state', 'customer-cancel-request', '', {
  from: 'top',
  to: 'bottom',
  via: [
    { x: 7720, y: 3650 },
    { x: 6650, y: 3650 },
    { x: 6650, y: 850 },
    { x: 7070, y: 850 },
  ],
})
addHorizontalSequence(['customer-cancel-request', 'store-cancel-decision'])
addEdge('store-cancel-decision', 'cancel-approved', 'Sim')
addEdge('store-cancel-decision', 'cancel-denied', 'Não')
addHorizontalSequence(['store-cancels', 'store-cancelled'])

addNode({ id: 'store-amends', x: 8100, y: 2450, actor: 'store', label: 'Propõe alteração de itens ou quantidades' })
addNode({ id: 'customer-amend-decision', x: 8750, y: 2450, actor: 'customer', kind: 'decision', label: 'Cliente aceita a alteração?' })
addNode({ id: 'amend-approved', x: 9400, y: 2200, kind: 'state', tone: 'success', label: 'Novo total aplicado; diferença devolvida quando existir' })
addNode({ id: 'amend-resume', x: 10050, y: 2200, kind: 'continuation', label: 'Retoma em “Loja prepara o pedido”' })
addNode({ id: 'amend-rejected', x: 9400, y: 2800, kind: 'terminal', tone: 'danger', label: 'Cliente recusa: pedido cancelado' })
addNode({ id: 'store-withdraws-amend', x: 10050, y: 2800, actor: 'store', label: 'Antes da resposta, Loja pode retirar a proposta' })
addEdge('store-prepares', 'store-amends', '', {
  from: 'top',
  to: 'bottom',
  via: [
    { x: 8370, y: 3650 },
    { x: 8680, y: 3650 },
    { x: 8680, y: 2700 },
    { x: 8370, y: 2700 },
  ],
})
addEdge('store-amends', 'customer-amend-decision')
addEdge('customer-amend-decision', 'amend-approved', 'Sim')
addEdge('amend-approved', 'amend-resume')
addEdge('customer-amend-decision', 'amend-rejected', 'Não')
addEdge('amend-rejected', 'store-withdraws-amend', 'Alternativa antes da resposta', { dashed: true })

// Customer pickup.
addNode({ id: 'customer-sees-pickup-code', x: 9400, y: 4850, actor: 'customer', label: 'Retirada: Cliente vê código de seis dígitos' })
addNode({ id: 'customer-goes-store', x: 10050, y: 4850, actor: 'customer', label: 'Cliente ou pessoa autorizada vai à Loja' })
addNode({ id: 'store-verifies-pickup', x: 10700, y: 4850, actor: 'store', label: 'Loja informa o código na tela' })
addNode({ id: 'pickup-code-valid', x: 11350, y: 4850, actor: 'store', kind: 'decision', label: 'Código válido?' })
addNode({ id: 'pickup-code-retry', x: 12000, y: 5300, kind: 'continuation', label: 'Não: confere código e tenta novamente' })
addNode({ id: 'pickup-delivered', x: 12000, y: 4700, kind: 'continuation', tone: 'success', label: 'Sim: retoma em “Pedido entregue”' })
addEdge('selected-receipt', 'customer-sees-pickup-code', 'Retirada', { from: 'bottom', to: 'top' })
addHorizontalSequence(['customer-sees-pickup-code', 'customer-goes-store', 'store-verifies-pickup', 'pickup-code-valid'])
addEdge('pickup-code-valid', 'pickup-delivered', 'Sim')
addEdge('pickup-code-valid', 'pickup-code-retry', 'Não')

// Dispatch alternatives, refusal, withdrawal, and package.
addNode({ id: 'store-withdraws-offer', x: 10700, y: 3000, actor: 'store', label: 'Antes do aceite, Loja pode retirar o chamado' })
addNode({ id: 'store-releases-driver', x: 11350, y: 3000, actor: 'store', label: 'Antes da coleta, Loja pode desvincular o entregador' })
addNode({ id: 'offer-reopened', x: 12000, y: 3000, kind: 'continuation', label: 'Pedido volta a “Loja solicita entrega”' })
addNode({ id: 'driver-no-show', x: 12650, y: 3000, actor: 'store', label: 'Se entregador não chega, Loja registra ausência' })
addNode({ id: 'no-show-reoffer', x: 13300, y: 3000, kind: 'continuation', label: 'Entregador liberado; Loja chama novamente' })
addEdge('dispatch-target', 'store-withdraws-offer', '', { from: 'top', to: 'bottom' })
addHorizontalSequence(['store-withdraws-offer', 'store-releases-driver', 'offer-reopened'])
addEdge('assigned-state', 'driver-no-show', '', { from: 'top', to: 'bottom' })
addEdge('driver-no-show', 'no-show-reoffer')

addNode({ id: 'driver-refuses', x: 12000, y: 5900, actor: 'driver', label: 'Recusa oferta direta, oferta expira ou outro aceita primeiro' })
addNode({ id: 'driver-refusal-result', x: 12650, y: 5900, kind: 'state', label: 'Oferta some da tela; pedido continua disponível quando aplicável' })
addNode({ id: 'reoffer-portal', x: 13300, y: 5900, kind: 'continuation', label: 'Retoma em “Entregador vê oferta”' })
addEdge('driver-accepts', 'driver-refuses', 'Não', {
  from: 'bottom',
  to: 'top',
  via: [
    { x: 12250, y: 4400 },
    { x: 12600, y: 4400 },
    { x: 12600, y: 5800 },
    { x: 12270, y: 5800 },
  ],
})
addHorizontalSequence(['driver-refuses', 'driver-refusal-result', 'reoffer-portal'])

addNode({ id: 'store-selects-batch', x: 10050, y: 6650, actor: 'store', label: 'Loja seleciona pedidos compatíveis' })
addNode({ id: 'store-creates-batch', x: 10700, y: 6650, actor: 'store', label: 'Cria pacote e escolhe pool, próprio ou específico' })
addNode({ id: 'driver-sees-batch', x: 11350, y: 6650, actor: 'driver', label: 'Entregador vê pacote e todas as paradas' })
addNode({ id: 'driver-accepts-batch', x: 12000, y: 6650, actor: 'driver', kind: 'decision', label: 'Aceita o pacote?' })
addNode({ id: 'batch-rejected', x: 12650, y: 7100, kind: 'state', label: 'Recusa direta: pacote volta à Loja' })
addNode({ id: 'batch-accepted', x: 12650, y: 6500, kind: 'continuation', label: 'Sim: cada pedido retoma em “Chegada na Loja”' })
addNode({ id: 'store-cancels-batch', x: 13300, y: 6650, actor: 'store', label: 'Antes da coleta, Loja pode cancelar o pacote' })
addEdge('request-delivery', 'store-selects-batch', 'Agrupar pedidos', {
  from: 'bottom',
  to: 'top',
  via: [
    { x: 10320, y: 4450 },
    { x: 9980, y: 4450 },
    { x: 9980, y: 6500 },
    { x: 10320, y: 6500 },
  ],
})
addHorizontalSequence(['store-selects-batch', 'store-creates-batch', 'driver-sees-batch', 'driver-accepts-batch'])
addEdge('driver-accepts-batch', 'batch-accepted', 'Sim')
addEdge('driver-accepts-batch', 'batch-rejected', 'Não')
addEdge('batch-rejected', 'store-cancels-batch')

// Store readiness and pickup confirmation methods.
addNode({ id: 'driver-waits-ready', x: 13950, y: 5350, actor: 'driver', label: 'Não: entregador aguarda; Loja conclui preparo' })
addNode({ id: 'ready-retry', x: 14600, y: 5350, kind: 'continuation', label: 'Retoma em “Pedido está pronto?”' })
addEdge('order-ready-check', 'driver-waits-ready', 'Não', { from: 'bottom', to: 'top' })
addEdge('driver-waits-ready', 'ready-retry')

addNode({ id: 'pickup-pin', x: 14600, y: 2700, actor: 'driver', label: 'PIN: entregador informa código à Loja' })
addNode({ id: 'store-confirms-pin', x: 15250, y: 2700, actor: 'store', label: 'Loja compara PIN e confirma coleta' })
addNode({ id: 'pickup-pin-resume', x: 15900, y: 2700, kind: 'continuation', label: 'Retoma em “Entregador coleta”' })
addNode({ id: 'pickup-qr', x: 14600, y: 2050, actor: 'store', label: 'QR: Loja mostra código e entregador escaneia' })
addNode({ id: 'pickup-qr-valid', x: 15250, y: 2050, actor: 'driver', kind: 'decision', label: 'QR válido?' })
addNode({ id: 'pickup-qr-resume', x: 15900, y: 1750, kind: 'continuation', label: 'Sim: retoma em “Entregador coleta”' })
addNode({ id: 'pickup-qr-fallback', x: 15900, y: 2350, actor: 'store', label: 'Não: renova QR ou confirma manualmente' })
addNode({ id: 'pickup-fallback-resume', x: 16550, y: 2350, kind: 'continuation', label: 'Retoma em “Entregador coleta”' })
addEdge('pickup-confirmation', 'pickup-pin', 'PIN', { from: 'top', to: 'bottom' })
addHorizontalSequence(['pickup-pin', 'store-confirms-pin', 'pickup-pin-resume'])
addEdge('pickup-confirmation', 'pickup-qr', 'QR', {
  from: 'top',
  to: 'bottom',
  via: [
    { x: 14850, y: 3500 },
    { x: 14500, y: 3500 },
    { x: 14500, y: 2250 },
    { x: 14870, y: 2250 },
  ],
})
addEdge('pickup-qr', 'pickup-qr-valid')
addEdge('pickup-qr-valid', 'pickup-qr-resume', 'Sim')
addEdge('pickup-qr-valid', 'pickup-qr-fallback', 'Não')
addEdge('pickup-qr-fallback', 'pickup-fallback-resume')

// Delayed address, in-transit cancellation, proactive correction.
addNode({ id: 'customer-proposes-address', x: 15900, y: 950, actor: 'customer', label: 'Pedido atrasado: Cliente escolhe ou cadastra novo endereço' })
addNode({ id: 'driver-sees-address', x: 16550, y: 950, actor: 'driver', label: 'Entregador recebe nova rota e valor' })
addNode({ id: 'driver-address-decision', x: 17200, y: 950, actor: 'driver', kind: 'decision', label: 'Aceita a nova rota?' })
addNode({ id: 'address-accepted', x: 17850, y: 700, kind: 'continuation', label: 'Sim: retoma em “Segue para o Cliente”' })
addNode({ id: 'address-refused-custody', x: 17850, y: 1300, kind: 'decision', label: 'Não ou expirou: já houve coleta?' })
addNode({ id: 'address-release', x: 18500, y: 1050, kind: 'continuation', label: 'Não: libera e chama outro entregador' })
addNode({ id: 'address-return', x: 18500, y: 1600, kind: 'continuation', label: 'Sim: continua em “Devolução à Loja”' })
addEdge('in-route', 'customer-proposes-address', 'Atraso', {
  from: 'top',
  to: 'bottom',
  via: [
    { x: 16170, y: 3500 },
    { x: 16500, y: 3500 },
    { x: 16500, y: 1150 },
    { x: 16170, y: 1150 },
  ],
})
addHorizontalSequence(['customer-proposes-address', 'driver-sees-address', 'driver-address-decision'])
addEdge('driver-address-decision', 'address-accepted', 'Sim')
addEdge('driver-address-decision', 'address-refused-custody', 'Não/tempo')
addEdge('address-refused-custody', 'address-release', 'Não')
addEdge('address-refused-custody', 'address-return', 'Sim')

addNode({ id: 'late-cancel-choice', x: 15900, y: 3050, actor: 'customer', kind: 'decision', label: 'Com atraso, cancelar mesmo podendo haver coleta?' })
addNode({ id: 'keep-waiting', x: 16550, y: 2800, kind: 'continuation', label: 'Continuar aguardando: retoma em “Em rota”' })
addNode({ id: 'late-cancel', x: 16550, y: 3350, actor: 'customer', label: 'Confirma cancelamento atrasado' })
addNode({ id: 'late-cancel-return', x: 17200, y: 3350, kind: 'continuation', label: 'Se houve coleta: continua em “Devolução à Loja”' })
addEdge('in-route', 'late-cancel-choice', 'Cancelar por atraso', { from: 'top', to: 'bottom', via: [{ x: 16170, y: 3700 }, { x: 16170, y: 3270 }] })
addEdge('late-cancel-choice', 'keep-waiting', 'Aguardar')
addEdge('late-cancel-choice', 'late-cancel', 'Cancelar')
addEdge('late-cancel', 'late-cancel-return')

addNode({ id: 'store-notices-problem', x: 19150, y: 750, actor: 'store', label: 'Loja percebe item faltando ou errado durante a entrega' })
addNode({ id: 'store-selects-correction', x: 19800, y: 750, actor: 'store', label: 'Seleciona itens, destino e tipo de entregador' })
addNode({ id: 'store-creates-redelivery', x: 20450, y: 750, actor: 'store', label: 'Cria reentrega sem cobrar novamente' })
addNode({ id: 'redelivery-active', x: 21100, y: 750, kind: 'state', tone: 'info', label: 'Cliente vê pedido “Em andamento” enquanto há solução ativa' })
addNode({ id: 'redelivery-resume', x: 21750, y: 750, kind: 'continuation', label: 'Reentrega retoma em “Loja prepara o pedido”' })
addHorizontalSequence(['store-notices-problem', 'store-selects-correction', 'store-creates-redelivery', 'redelivery-active', 'redelivery-resume'])

// Handoff alternatives.
addNode({ id: 'customer-self-confirms', x: 17850, y: 2850, actor: 'customer', label: 'Cliente confirma recebimento no aplicativo' })
addNode({ id: 'admin-handoff-override', x: 18500, y: 2850, actor: 'admin', label: 'Excepcionalmente, ADMIN confirma entrega com justificativa' })
addNode({ id: 'handoff-resume', x: 19150, y: 2850, kind: 'continuation', label: 'Retoma em “Pedido entregue”' })
addNode({ id: 'invalid-handoff', x: 17850, y: 4900, kind: 'state', tone: 'warning', label: 'Código inválido ou confirmação já concluída' })
addNode({ id: 'handoff-retry', x: 18500, y: 4900, kind: 'continuation', label: 'Atualiza a tela e tenta novamente quando necessário' })
addEdge('handoff-valid', 'customer-self-confirms', 'Confirmar no app', { from: 'top', to: 'bottom' })
addHorizontalSequence(['customer-self-confirms', 'admin-handoff-override', 'handoff-resume'])
addEdge('handoff-valid', 'invalid-handoff', 'Não', { from: 'bottom', to: 'top' })
addEdge('invalid-handoff', 'handoff-retry')

// Post-sale branch above the right side.
addNode({ id: 'customer-opens-claim', x: 19800, y: 1700, actor: 'customer', label: 'Abre reclamação: item faltando, errado ou danificado' })
addNode({ id: 'customer-selects-claim', x: 20450, y: 1700, actor: 'customer', label: 'Seleciona item, componente, quantidade e anexa foto' })
addNode({ id: 'customer-prefers-remedy', x: 21100, y: 1700, actor: 'customer', label: 'Escolhe preferência: Reembolso ou Reentrega' })
addNode({ id: 'customer-redelivery-address', x: 21750, y: 1700, actor: 'customer', label: 'Se quiser, informa endereço alternativo para reentrega' })
addNode({ id: 'store-sees-claim', x: 22400, y: 1700, actor: 'store', label: 'Loja abre reclamação e evidências' })
addNode({ id: 'store-claim-decision', x: 23050, y: 1700, actor: 'store', kind: 'decision', label: 'Qual solução a Loja escolhe?' })
addNode({ id: 'store-refunds', x: 23700, y: 1150, actor: 'store', label: 'Autoriza Reembolso exato' })
addNode({ id: 'claim-refunded', x: 24350, y: 1150, kind: 'terminal', tone: 'success', label: 'Reembolso registrado; reclamação encerrada' })
addNode({ id: 'store-redelivers', x: 23700, y: 1700, actor: 'store', label: 'Escolhe itens, destino e entregador da Reentrega' })
addNode({ id: 'claim-redelivery-active', x: 24350, y: 1700, kind: 'state', tone: 'info', label: 'Pedido permanece em andamento' })
addNode({ id: 'claim-redelivery-resume', x: 25000, y: 1700, kind: 'continuation', label: 'Retoma em “Loja prepara o pedido”' })
addNode({ id: 'store-contests-claim', x: 23700, y: 2350, actor: 'store', label: 'Contesta e envia caso para ADMIN' })
addNode({ id: 'customer-disputes-own-claim', x: 23700, y: 2900, actor: 'customer', label: 'Na reclamação aberta pelo Cliente, pode contestar a solução' })
addNode({ id: 'admin-reviews-claim', x: 24350, y: 2500, actor: 'admin', label: 'ADMIN revisa pedido, mensagens e evidências' })
addNode({ id: 'admin-claim-decision', x: 25000, y: 2500, actor: 'admin', kind: 'decision', label: 'Decide Reembolso, sem reembolso, Reentrega ou responsabilidade' })
addNode({ id: 'admin-refund-outcome', x: 25650, y: 2050, kind: 'terminal', tone: 'success', label: 'Reembolso ou encerramento registrado' })
addNode({ id: 'admin-redelivery-outcome', x: 25650, y: 2750, kind: 'continuation', label: 'Se Reentrega: retoma em “Loja prepara o pedido”' })
addEdge('post-delivery-problem', 'customer-opens-claim', 'Sim', { from: 'top', to: 'bottom' })
addHorizontalSequence(['customer-opens-claim', 'customer-selects-claim', 'customer-prefers-remedy', 'customer-redelivery-address', 'store-sees-claim', 'store-claim-decision'])
addEdge('store-claim-decision', 'store-refunds', 'Reembolso')
addEdge('store-refunds', 'claim-refunded')
addEdge('store-claim-decision', 'store-redelivers', 'Reentrega')
addHorizontalSequence(['store-redelivers', 'claim-redelivery-active', 'claim-redelivery-resume'])
addEdge('store-claim-decision', 'store-contests-claim', 'Contestar')
addEdge('store-contests-claim', 'admin-reviews-claim')
addEdge('customer-disputes-own-claim', 'admin-reviews-claim')
addEdge('admin-reviews-claim', 'admin-claim-decision')
addEdge('admin-claim-decision', 'admin-refund-outcome', 'Encerrar')
addEdge('admin-claim-decision', 'admin-redelivery-outcome', 'Reentrega')

// Driver problem menu and named branches.
addNode({ id: 'driver-problem-menu', x: 15900, y: 5350, actor: 'driver', label: 'Durante a rota, abre o menu de problema' })
addNode({ id: 'problem-reason', x: 16550, y: 5350, actor: 'driver', kind: 'decision', label: 'O que aconteceu?' })
addEdge('in-route', 'driver-problem-menu', 'Problema', { from: 'bottom', to: 'top' })
addEdge('driver-problem-menu', 'problem-reason')

const problemPortals = [
  ['portal-attempt', 13900, 'Ramo abaixo: Cliente ausente ou Endereço incorreto'],
  ['portal-payment-refused', 15100, 'Ramo abaixo: Pagamento recusado'],
  ['portal-cannot-continue', 16300, 'Ramo abaixo: Não pode continuar'],
  ['portal-damage', 17500, 'Ramo abaixo: Registra avaria'],
  ['portal-unsafe', 18700, 'Ramo abaixo: Local inseguro'],
]
for (const [id, x, label] of problemPortals) {
  addNode({ id, x, y: 6000, width: 1000, height: 112, kind: 'continuation', label })
  const target = nodeByRaw.get(id)
  const source = nodeByRaw.get('problem-reason')
  addEdge('problem-reason', id, '', {
    from: 'bottom',
    to: 'top',
    via: [
      { x: source.x + source.width / 2, y: 5750 },
      { x: target.x + target.width / 2, y: 5750 },
    ],
  })
}

// Failed attempt: absent or wrong address.
addNode({ id: 'heading-attempt', x: 13900, y: 6350, width: 3200, kind: 'heading', label: 'Cliente ausente ou endereço incorreto' })
addNode({ id: 'driver-confirms-arrival', x: 13900, y: 6550, actor: 'driver', label: 'Confirma chegada e tenta contato pelo pedido' })
addNode({ id: 'customer-responds', x: 14550, y: 6550, actor: 'customer', kind: 'decision', label: 'Cliente responde a tempo?' })
addNode({ id: 'attempt-resume-handoff', x: 15200, y: 6300, kind: 'continuation', label: 'Sim: retoma em “Confirmação de recebimento”' })
addNode({ id: 'attempt-not-completed', x: 15200, y: 6900, kind: 'state', tone: 'warning', label: 'Não: tentativa não concluída' })
addNode({ id: 'attempt-remedy', x: 15850, y: 6900, actor: 'store', kind: 'decision', label: 'Loja/ADMIN oferece nova tentativa ou solução?' })
addNode({ id: 'attempt-redelivery', x: 16500, y: 6600, kind: 'continuation', label: 'Sim: retoma em preparo/coleta comum' })
addNode({ id: 'attempt-failed', x: 16500, y: 7250, kind: 'terminal', tone: 'danger', label: 'Não: entrega não realizada definitivamente' })
addHorizontalSequence(['driver-confirms-arrival', 'customer-responds'])
addEdge('customer-responds', 'attempt-resume-handoff', 'Sim')
addEdge('customer-responds', 'attempt-not-completed', 'Não')
addEdge('attempt-not-completed', 'attempt-remedy')
addEdge('attempt-remedy', 'attempt-redelivery', 'Sim')
addEdge('attempt-remedy', 'attempt-failed', 'Não')

// Payment refused at delivery.
addNode({ id: 'heading-refused-payment', x: 17600, y: 6350, width: 3600, kind: 'heading', label: 'Pagamento recusado na entrega' })
addNode({ id: 'driver-selects-refused-payment', x: 17600, y: 6550, actor: 'driver', label: 'Seleciona Pagamento recusado' })
addNode({ id: 'refused-payment-valid', x: 18250, y: 6550, kind: 'state', tone: 'warning', label: 'Opção disponível apenas para dinheiro ou maquininha' })
addNode({ id: 'refused-payment-return', x: 18900, y: 6550, kind: 'continuation', label: 'Continua em “Devolução à Loja”' })
addNode({ id: 'refused-payment-final', x: 19550, y: 6550, kind: 'terminal', tone: 'danger', label: 'Pedido não realizado; sem disputa de cobrança online' })
addHorizontalSequence(['driver-selects-refused-payment', 'refused-payment-valid', 'refused-payment-return', 'refused-payment-final'])

// Cannot continue and rescue.
addNode({ id: 'heading-cannot', x: 20500, y: 6350, width: 7700, kind: 'heading', label: 'Não pode continuar: devolver ou transferir para outro entregador' })
addNode({ id: 'cannot-continue', x: 20500, y: 6550, actor: 'driver', label: 'Seleciona Não pode continuar' })
addNode({ id: 'has-custody', x: 21150, y: 6550, kind: 'decision', label: 'Já coletou o pedido?' })
addNode({ id: 'release-before-pickup', x: 21800, y: 6250, kind: 'continuation', label: 'Não: libera entrega e Loja chama novamente' })
addNode({ id: 'return-or-rescue', x: 21800, y: 6900, actor: 'driver', kind: 'decision', label: 'Sim: devolver à Loja ou solicitar resgate?' })
addNode({ id: 'cannot-return', x: 22450, y: 7350, kind: 'continuation', label: 'Devolver: continua em “Devolução à Loja”' })
addNode({ id: 'request-rescue', x: 22450, y: 6750, actor: 'driver', label: 'Solicita resgate e compartilha ponto atual' })
addNode({ id: 'store-retargets-rescue', x: 23100, y: 6750, actor: 'store', label: 'Loja escolhe pool, próprio ou específico antes do aceite' })
addNode({ id: 'rescuer-decides', x: 23750, y: 6750, actor: 'driver', kind: 'decision', label: 'Novo entregador aceita o resgate?' })
addNode({ id: 'rescue-refused', x: 24400, y: 7350, kind: 'continuation', label: 'Não: Loja pode chamar outro entregador' })
addNode({ id: 'rescuer-sees-point', x: 24400, y: 6600, actor: 'driver', label: 'Sim: vê ponto privado e navega até o entregador original' })
addNode({ id: 'rescuer-arrives', x: 25050, y: 6600, actor: 'driver', label: 'Registra chegada no ponto de resgate' })
addNode({ id: 'origin-shows-code', x: 25700, y: 6600, actor: 'driver', label: 'Entregador original gera código de transferência' })
addNode({ id: 'rescuer-receives-cargo', x: 26350, y: 6600, actor: 'driver', label: 'Novo entregador recebe o pedido' })
addNode({ id: 'rescue-source-missing', x: 25050, y: 7350, actor: 'driver', label: 'Se origem não aparece, registra indisponibilidade' })
addNode({ id: 'rescue-resume-route', x: 27000, y: 6600, kind: 'continuation', label: 'Após transferência, retoma em “Segue para o Cliente”' })
addHorizontalSequence(['cannot-continue', 'has-custody'])
addEdge('has-custody', 'release-before-pickup', 'Não')
addEdge('has-custody', 'return-or-rescue', 'Sim')
addEdge('return-or-rescue', 'cannot-return', 'Devolver')
addEdge('return-or-rescue', 'request-rescue', 'Resgate')
addHorizontalSequence(['request-rescue', 'store-retargets-rescue', 'rescuer-decides'])
addEdge('rescuer-decides', 'rescue-refused', 'Não')
addEdge('rescuer-decides', 'rescuer-sees-point', 'Sim')
addHorizontalSequence(['rescuer-sees-point', 'rescuer-arrives', 'origin-shows-code', 'rescuer-receives-cargo', 'rescue-resume-route'])
addEdge('rescuer-arrives', 'rescue-source-missing', 'Origem indisponível')

// Damage.
addNode({ id: 'heading-damage', x: 27900, y: 6350, width: 5600, kind: 'heading', label: 'Avaria durante transporte' })
addNode({ id: 'driver-reports-damage', x: 27900, y: 6550, actor: 'driver', label: 'Registra avaria: categoria, foto e observação' })
addNode({ id: 'store-damage-decision', x: 28550, y: 6550, actor: 'store', kind: 'decision', label: 'Loja aceita a avaria?' })
addNode({ id: 'damage-remedy-decision', x: 29200, y: 6250, actor: 'store', kind: 'decision', label: 'Reentrega ou Reembolso?' })
addNode({
  id: 'damage-redelivery',
  x: 29850,
  y: 6000,
  kind: 'continuation',
  label: 'Reentrega: Cliente vê “Em andamento” e retoma em “Loja prepara o pedido”',
})
addNode({ id: 'damage-refund', x: 29850, y: 6600, kind: 'state', tone: 'success', label: 'Reembolso registrado' })
addNode({ id: 'damage-admin', x: 29200, y: 7350, actor: 'admin', label: 'Se Loja contesta ou não responde, ADMIN decide' })
addNode({ id: 'damage-admin-outcome', x: 29850, y: 7350, kind: 'continuation', label: 'ADMIN escolhe Reembolso, Reentrega ou responsabilidade' })
addNode({ id: 'damage-remnants', x: 30500, y: 6550, actor: 'store', kind: 'decision', label: 'Restos precisam voltar?' })
addNode({ id: 'damage-return', x: 31150, y: 6250, kind: 'continuation', label: 'Sim: continua em “Devolução à Loja”' })
addNode({ id: 'damage-waive', x: 31150, y: 6900, actor: 'store', label: 'Não: Loja dispensa devolução na tela' })
addNode({
  id: 'damage-customer-status',
  x: 31800,
  y: 6550,
  kind: 'state',
  tone: 'info',
  label: 'Cliente vê somente o estado útil: “Em andamento” ou resultado final',
})
addHorizontalSequence(['driver-reports-damage', 'store-damage-decision'])
addEdge('store-damage-decision', 'damage-remedy-decision', 'Aceita')
addEdge('damage-remedy-decision', 'damage-redelivery', 'Reentrega')
addEdge('damage-remedy-decision', 'damage-refund', 'Reembolso')
addEdge('store-damage-decision', 'damage-admin', 'Contesta/tempo')
addEdge('damage-admin', 'damage-admin-outcome')
addEdge('damage-refund', 'damage-remnants')
addEdge('damage-admin-outcome', 'damage-remnants')
addEdge('damage-remnants', 'damage-return', 'Sim')
addEdge('damage-remnants', 'damage-waive', 'Não')
addEdge('damage-waive', 'damage-customer-status')

// Unsafe location.
addNode({ id: 'heading-unsafe', x: 32600, y: 7850, width: 5900, kind: 'heading', label: 'Local inseguro' })
addNode({ id: 'driver-reports-unsafe', x: 32600, y: 8050, actor: 'driver', label: 'Seleciona Local inseguro e registra relato privado' })
addNode({ id: 'unsafe-custody', x: 33250, y: 8050, kind: 'decision', label: 'Já coletou o pedido?' })
addNode({ id: 'unsafe-release', x: 33900, y: 7750, kind: 'continuation', label: 'Não: libera e Loja chama novamente' })
addNode({ id: 'unsafe-return', x: 33900, y: 8400, kind: 'continuation', label: 'Sim: continua em “Devolução à Loja”' })
addNode({ id: 'admin-safe-decision', x: 34550, y: 8050, actor: 'admin', label: 'ADMIN decide nova tentativa segura, cancelamento ou Reembolso' })
addNode({ id: 'unsafe-retry', x: 35200, y: 7750, kind: 'continuation', label: 'Nova tentativa: retoma em preparo/coleta comum' })
addNode({ id: 'unsafe-final', x: 35200, y: 8400, kind: 'terminal', tone: 'danger', label: 'Cancelado ou não realizado; Cliente vê resultado final' })
addHorizontalSequence(['driver-reports-unsafe', 'unsafe-custody'])
addEdge('unsafe-custody', 'unsafe-release', 'Não')
addEdge('unsafe-custody', 'unsafe-return', 'Sim')
addEdge('unsafe-return', 'admin-safe-decision')
addEdge('admin-safe-decision', 'unsafe-retry', 'Tentar')
addEdge('admin-safe-decision', 'unsafe-final', 'Encerrar')

// Shared return path.
addNode({ id: 'heading-return', x: 20500, y: 8850, width: 6000, kind: 'heading', label: 'Devolução à Loja — caminho comum' })
addNode({ id: 'driver-returns-store', x: 20500, y: 9100, actor: 'driver', label: 'Entregador volta à Loja com o pedido' })
addNode({ id: 'driver-adds-return-photo', x: 21150, y: 9100, actor: 'driver', label: 'Pode anexar fotos privadas da devolução' })
addNode({ id: 'driver-marks-returned', x: 21800, y: 9100, actor: 'driver', label: 'Marca “Devolvi na Loja”' })
addNode({ id: 'store-confirms-return', x: 22450, y: 9100, actor: 'store', label: 'Loja confirma devolução' })
addNode({ id: 'admin-confirms-return', x: 23100, y: 9100, actor: 'admin', label: 'Se continuar pendente, ADMIN confirma devolução' })
addNode({ id: 'return-closed', x: 23750, y: 9100, kind: 'terminal', tone: 'success', label: 'Confirma devolução; custódia encerrada' })
addHorizontalSequence(['driver-returns-store', 'driver-adds-return-photo', 'driver-marks-returned', 'store-confirms-return', 'admin-confirms-return', 'return-closed'])

// Geometry and content validation.
const ids = new Set(['0', '1'])
for (const node of nodes) {
  if (ids.has(node.id)) throw new Error(`Duplicate cell id: ${node.id}`)
  ids.add(node.id)
  if (node.x < 0 || node.y < 0 || node.x + node.width > WIDTH || node.y + node.height > HEIGHT) {
    throw new Error(`Node outside canvas: ${node.rawId}`)
  }
}
for (const edge of edges) {
  if (ids.has(edge.id)) throw new Error(`Duplicate edge id: ${edge.id}`)
  ids.add(edge.id)
}

function isDecorative(node) {
  return node.kind === 'heading'
}

for (let first = 0; first < nodes.length; first += 1) {
  const a = nodes[first]
  for (let second = first + 1; second < nodes.length; second += 1) {
    const b = nodes[second]
    if (isDecorative(a) || isDecorative(b)) continue
    const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
    const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
    if (overlapX > 4 && overlapY > 4) throw new Error(`Overlapping nodes: ${a.rawId} and ${b.rawId}`)
  }
}

function segmentIntersectsNode(a, b, node) {
  const inset = 6
  const left = node.x + inset
  const right = node.x + node.width - inset
  const top = node.y + inset
  const bottom = node.y + node.height - inset
  if (a.x === b.x) {
    return a.x > left && a.x < right &&
      Math.min(Math.max(a.y, b.y), bottom) - Math.max(Math.min(a.y, b.y), top) > 1
  }
  if (a.y === b.y) {
    return a.y > top && a.y < bottom &&
      Math.min(Math.max(a.x, b.x), right) - Math.max(Math.min(a.x, b.x), left) > 1
  }
  throw new Error(`Non-orthogonal edge: ${a.x},${a.y} -> ${b.x},${b.y}`)
}

for (const edge of edges) {
  for (let index = 0; index < edge.points.length - 1; index += 1) {
    for (const node of nodes) {
      if (node === edge.source || node === edge.target || isDecorative(node)) continue
      if (segmentIntersectsNode(edge.points[index], edge.points[index + 1], node)) {
        throw new Error(`Edge crosses card: ${edge.sourceRaw} -> ${edge.targetRaw} crosses ${node.rawId}`)
      }
    }
  }
}

const visibleText = nodes.map((node) => node.label).join('\n')
for (const forbidden of ['FulfillmentTask', 'DeliveryJob', 'Assignment', 'CorrectionRun', 'RescueRun', 'OPS-', 'COBERTURA', 'GAP']) {
  if (visibleText.includes(forbidden)) throw new Error(`Forbidden technical term: ${forbidden}`)
}
for (const required of [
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
  'Abre reclamação',
  'Reembolso',
  'Reentrega',
  'Confirma devolução',
  'Encerra atendimento',
]) {
  if (!visibleText.includes(required)) throw new Error(`Missing coverage: ${required}`)
}

function isLegendNode(node) {
  return node.rawId.startsWith('legend-')
}

function nodeCenter(node) {
  return {
    x: node.x + node.width / 2,
    y: node.y + node.height / 2,
  }
}

function sideForPoint(node, point) {
  if (point.x === node.x) return 'left'
  if (point.x === node.x + node.width) return 'right'
  if (point.y === node.y) return 'top'
  if (point.y === node.y + node.height) return 'bottom'
  throw new Error(`Point does not touch ${node.rawId}: ${point.x},${point.y}`)
}

function verticalSide(side) {
  return {
    left: 'top',
    right: 'bottom',
    top: 'left',
    bottom: 'right',
  }[side]
}

function deduplicatePoints(points) {
  return points.filter((point, index) => {
    const previous = points[index - 1]
    return !previous || point.x !== previous.x || point.y !== previous.y
  })
}

function genericVerticalRoute(source, target) {
  const start = anchor(source, 'bottom')
  const end = anchor(target, 'top')
  if (start.x === end.x) return [start, end]
  const middleY = Math.round((start.y + end.y) / 2)
  return [start, { x: start.x, y: middleY }, { x: end.x, y: middleY }, end]
}

function projectVerticalLayout() {
  const centerX = VERTICAL_WIDTH / 2
  const horizontalScale = 2
  const startNode = nodeByRaw.get('open-store')
  const startCenter = nodeCenter(startNode)
  const spineCenterY = startCenter.y
  const firstCenterY = 420
  const minimumVerticalGap = 150

  const projectedNodes = nodes.map((node) => {
    const center = nodeCenter(node)
    const projected = {
      ...node,
      x: Math.round(centerX + (center.y - spineCenterY) * horizontalScale - node.width / 2),
      y: Math.round(firstCenterY + (center.x - startCenter.x) - node.height / 2),
      baseCenterY: Math.round(firstCenterY + (center.x - startCenter.x)),
    }
    return projected
  })
  const projectedByRaw = new Map(projectedNodes.map((node) => [node.rawId, node]))
  const functionalNodes = projectedNodes.filter((node) => !isDecorative(node) && !isLegendNode(node))

  let changed = true
  for (let pass = 0; pass < projectedNodes.length * 4 && changed; pass += 1) {
    changed = false
    for (const edge of edges) {
      const source = projectedByRaw.get(edge.sourceRaw)
      const target = projectedByRaw.get(edge.targetRaw)
      const minimumTargetY = source.y + source.height + minimumVerticalGap
      if (target.y < minimumTargetY) {
        target.y = minimumTargetY
        changed = true
      }
    }

    const ordered = [...functionalNodes].sort((a, b) => a.y - b.y || a.x - b.x || a.rawId.localeCompare(b.rawId))
    for (let first = 0; first < ordered.length; first += 1) {
      const a = ordered[first]
      for (let second = first + 1; second < ordered.length; second += 1) {
        const b = ordered[second]
        const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
        const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
        if (overlapX > 30 && overlapY > -80) {
          const nextY = a.y + a.height + 100
          if (b.y < nextY) {
            b.y = nextY
            changed = true
          }
        }
      }
    }
  }
  if (changed) throw new Error('Vertical layout did not converge')

  const functionalBottom = Math.max(...functionalNodes.map((node) => node.y + node.height))
  let decorationY = functionalBottom + 500
  for (const node of projectedNodes.filter(isLegendNode)) {
    const legendIndex = projectedNodes.filter(isLegendNode).findIndex((candidate) => candidate.rawId === node.rawId)
    node.x = 300 + legendIndex * 1250
    node.y = decorationY
  }
  decorationY += 180
  for (const node of projectedNodes.filter((candidate) => candidate.rawId === 'title' || candidate.rawId === 'subtitle')) {
    node.x = node.rawId === 'title' ? 300 : 4000
    node.y = decorationY
  }
  for (const node of projectedNodes.filter((candidate) =>
    isDecorative(candidate) && candidate.rawId !== 'title' && candidate.rawId !== 'subtitle')) {
    const center = nodeCenter(nodeByRaw.get(node.rawId))
    node.x = 220
    node.y = Math.max(firstCenterY + 250, Math.round(firstCenterY + (center.x - startCenter.x) - 120))
    node.width = Math.min(3200, node.width)
  }

  const projectedEdges = edges.map((edge) => {
    const source = projectedByRaw.get(edge.sourceRaw)
    const target = projectedByRaw.get(edge.targetRaw)
    const sourceCenter = nodeCenter(edge.source)
    const targetCenter = nodeCenter(edge.target)
    const sourceBaseShift = nodeCenter(source).y - source.baseCenterY
    const targetBaseShift = nodeCenter(target).y - target.baseCenterY
    const sourceSide = verticalSide(sideForPoint(edge.source, edge.points[0]))
    const targetSide = verticalSide(sideForPoint(edge.target, edge.points.at(-1)))

    function shiftAt(oldX) {
      if (sourceCenter.x === targetCenter.x) return sourceBaseShift
      const ratio = Math.max(0, Math.min(1, (oldX - sourceCenter.x) / (targetCenter.x - sourceCenter.x)))
      return sourceBaseShift + (targetBaseShift - sourceBaseShift) * ratio
    }

    function projectPoint(point) {
      return {
        x: Math.round(centerX + (point.y - spineCenterY) * horizontalScale),
        y: Math.round(firstCenterY + (point.x - startCenter.x) + shiftAt(point.x)),
      }
    }

    let points = [
      anchor(source, sourceSide),
      ...edge.points.slice(1, -1).map(projectPoint),
      anchor(target, targetSide),
    ]
    points = deduplicatePoints(points)
    const isOrthogonal = points.every((point, index) => {
      const next = points[index + 1]
      return !next || point.x === next.x || point.y === next.y
    })
    if (!isOrthogonal || sourceCenter.x === targetCenter.x) points = genericVerticalRoute(source, target)

    return {
      ...edge,
      source,
      target,
      points,
    }
  })

  function routeIsClear(edge, points) {
    for (let index = 0; index < points.length - 1; index += 1) {
      for (const node of projectedNodes) {
        if (node.rawId === edge.sourceRaw || node.rawId === edge.targetRaw || isDecorative(node)) continue
        if (segmentIntersectsNode(points[index], points[index + 1], node)) return false
      }
    }
    return true
  }

  for (const edge of projectedEdges) {
    if (routeIsClear(edge, edge.points)) continue
    const start = anchor(edge.source, 'bottom')
    const end = anchor(edge.target, 'top')
    const verticalRoom = end.y - start.y
    const middleCandidates = [0.5, 0.25, 0.75, 0.12, 0.88]
      .map((ratio) => Math.round(start.y + verticalRoom * ratio))
    const candidates = middleCandidates.map((middleY) =>
      deduplicatePoints([start, { x: start.x, y: middleY }, { x: end.x, y: middleY }, end]))
    const sourceCorridorY = start.y + Math.max(30, Math.min(70, Math.floor(verticalRoom / 3)))
    const targetCorridorY = end.y - Math.max(30, Math.min(70, Math.floor(verticalRoom / 3)))
    const laneCandidates = [
      edge.source.x - 100,
      edge.source.x + edge.source.width + 100,
      edge.target.x - 100,
      edge.target.x + edge.target.width + 100,
      Math.min(start.x, end.x) - 450,
      Math.max(start.x, end.x) + 450,
    ].filter((laneX) => laneX > 100 && laneX < VERTICAL_WIDTH - 100)
    for (const laneX of laneCandidates) {
      candidates.push(deduplicatePoints([
        start,
        { x: start.x, y: sourceCorridorY },
        { x: laneX, y: sourceCorridorY },
        { x: laneX, y: targetCorridorY },
        { x: end.x, y: targetCorridorY },
        end,
      ]))
    }
    const clear = candidates.find((points) => routeIsClear(edge, points))
    if (clear) edge.points = clear
  }

  const height = Math.ceil((Math.max(...projectedNodes.map((node) => node.y + node.height)) + 500) / 100) * 100
  return {
    width: VERTICAL_WIDTH,
    height,
    nodes: projectedNodes,
    edges: projectedEdges,
  }
}

const verticalLayout = projectVerticalLayout()

function validateProjectedLayout(layout, name) {
  for (const node of layout.nodes) {
    if (node.x < 0 || node.y < 0 || node.x + node.width > layout.width || node.y + node.height > layout.height) {
      throw new Error(`${name} node outside canvas: ${node.rawId}`)
    }
  }
  for (let first = 0; first < layout.nodes.length; first += 1) {
    const a = layout.nodes[first]
    for (let second = first + 1; second < layout.nodes.length; second += 1) {
      const b = layout.nodes[second]
      if (isDecorative(a) || isDecorative(b)) continue
      const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
      const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
      if (overlapX > 4 && overlapY > 4) throw new Error(`${name} overlapping nodes: ${a.rawId} and ${b.rawId}`)
    }
  }
  for (const edge of layout.edges) {
    for (let index = 0; index < edge.points.length - 1; index += 1) {
      for (const node of layout.nodes) {
        if (node.rawId === edge.sourceRaw || node.rawId === edge.targetRaw || isDecorative(node)) continue
        if (segmentIntersectsNode(edge.points[index], edge.points[index + 1], node)) {
          throw new Error(`${name} edge crosses card: ${edge.sourceRaw} -> ${edge.targetRaw} crosses ${node.rawId}`)
        }
      }
    }
  }
}

validateProjectedLayout(verticalLayout, 'Vertical')

function actorBadge(actorKey) {
  if (!actorKey) return ''
  const actor = actors[actorKey]
  return `<span style="background-color:${actor.fill};color:${actor.text};border:1px solid ${actor.stroke};border-radius:10px;padding:3px 8px;font-size:14px;font-weight:700;">${actor.label}</span><br><br>`
}

function nodeStyle(node) {
  if (node.kind === 'heading') {
    return `text;html=1;strokeColor=none;fillColor=none;align=left;verticalAlign=middle;fontColor=#17212B;fontSize=${node.fontSize};fontStyle=1;`
  }
  if (node.kind === 'legend' && node.actor) {
    const actor = actors[node.actor]
    return `rounded=1;whiteSpace=wrap;html=1;align=center;verticalAlign=middle;fillColor=${actor.fill};strokeColor=${actor.stroke};strokeWidth=2;fontColor=${actor.text};fontSize=16;fontStyle=1;`
  }
  const color = node.actor ? actors[node.actor] : tones[node.tone]
  const base = `whiteSpace=wrap;html=1;align=center;verticalAlign=middle;fillColor=${color.fill};strokeColor=${color.stroke};strokeWidth=2.5;fontColor=${color.text};fontSize=${node.fontSize};spacing=12;`
  if (node.kind === 'decision') return `rhombus;${base}`
  if (node.kind === 'continuation') return `shape=hexagon;perimeter=hexagonPerimeter2;fixedSize=1;${base}`
  if (node.kind === 'terminal') return `rounded=1;arcSize=50;${base}fontStyle=1;`
  return `rounded=1;${base}`
}

function nodeValue(node) {
  if (node.kind === 'heading') return escapeXml(node.label)
  if (node.kind === 'legend') return escapeXml(node.label)
  const decision = node.kind === 'decision' ? '<b>DECISÃO</b><br>' : ''
  return escapeXml(`${actorBadge(node.actor)}${decision}${node.label}`)
}

function nodeCell(node, prefix, parentId) {
  return `<mxCell id="${prefix}${node.id}" parent="${parentId}" style="${nodeStyle(node)}" value="${nodeValue(node)}" vertex="1">` +
    `<mxGeometry x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" as="geometry" />` +
    '</mxCell>'
}

function edgeCell(edge, prefix, parentId) {
  const waypoints = edge.points.slice(1, -1).map((point) => `<mxPoint x="${point.x}" y="${point.y}" />`).join('')
  const style = `edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;endArrow=block;endFill=1;` +
    `strokeColor=${edge.color};strokeWidth=2.5;${edge.dashed ? 'dashed=1;' : ''}fontSize=${EDGE_FONT};fontColor=#111827;labelBackgroundColor=#FFFFFF;`
  return `<mxCell id="${prefix}${edge.id}" edge="1" parent="${parentId}" source="${prefix}${edge.source.id}" target="${prefix}${edge.target.id}" style="${style}" value="${escapeXml(edge.label)}">` +
    `<mxGeometry relative="1" as="geometry"><Array as="points">${waypoints}</Array></mxGeometry>` +
    '</mxCell>'
}

function renderDiagram({ id, name, width, height, diagramNodes, diagramEdges, prefix = '' }) {
  const rootId = `${prefix}0`
  const parentId = `${prefix}1`
  return `<diagram id="${id}" name="${escapeXml(name)}">` +
    `<mxGraphModel dx="1800" dy="1000" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="0" pageScale="1" pageWidth="${width}" pageHeight="${height}" math="0" shadow="0">` +
      `<root><mxCell id="${rootId}" /><mxCell id="${parentId}" parent="${rootId}" />` +
        diagramEdges.map((edge) => edgeCell(edge, prefix, parentId)).join('') +
        diagramNodes.map((node) => nodeCell(node, prefix, parentId)).join('') +
      '</root>' +
    '</mxGraphModel>' +
  '</diagram>'
}

const xml =
  '<mxfile host="Electron" compressed="false" modified="2026-07-24T00:00:00.000Z" agent="Codex" version="24.7.17">' +
    renderDiagram({
      id: 'human-order-lifecycle-horizontal',
      name: 'Ciclo funcional do pedido — horizontal',
      width: WIDTH,
      height: HEIGHT,
      diagramNodes: nodes,
      diagramEdges: edges,
    }) +
    renderDiagram({
      id: 'human-order-lifecycle-vertical',
      name: 'Ciclo funcional do pedido — vertical',
      width: verticalLayout.width,
      height: verticalLayout.height,
      diagramNodes: verticalLayout.nodes,
      diagramEdges: verticalLayout.edges,
      prefix: 'vertical-',
    }) +
  '</mxfile>\n'

writeFileSync(outputPath, xml, 'utf8')

function wrapText(text, maxCharacters) {
  const words = String(text).split(/\s+/)
  const lines = []
  let line = ''
  for (const word of words) {
    if (line && `${line} ${word}`.length > maxCharacters) {
      lines.push(line)
      line = word
    } else {
      line = `${line} ${word}`.trim()
    }
  }
  if (line) lines.push(line)
  return lines
}

function edgeLabelPoint(edge) {
  let best = { length: -1, x: 0, y: 0 }
  for (let index = 0; index < edge.points.length - 1; index += 1) {
    const a = edge.points[index]
    const b = edge.points[index + 1]
    const length = Math.abs(a.x - b.x) + Math.abs(a.y - b.y)
    if (length > best.length) best = { length, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
  }
  return best
}

function previewSvg(layoutNodes = nodes, layoutEdges = edges, width = WIDTH, height = HEIGHT) {
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    '<defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="#4B5F6B"/></marker></defs>',
    '<rect width="100%" height="100%" fill="#FFFFFF"/>',
  ]
  for (const edge of layoutEdges) {
    const path = edge.points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x},${point.y}`).join(' ')
    parts.push(`<path d="${path}" fill="none" stroke="${edge.color}" stroke-width="2.5" ${edge.dashed ? 'stroke-dasharray="9 7"' : ''} marker-end="url(#arrow)"/>`)
    if (edge.label) {
      const point = edgeLabelPoint(edge)
      const labelWidth = Math.max(80, edge.label.length * 8 + 20)
      parts.push(`<rect x="${point.x - labelWidth / 2}" y="${point.y - 18}" width="${labelWidth}" height="28" rx="5" fill="#FFFFFF" opacity=".96"/>`)
      parts.push(`<text x="${point.x}" y="${point.y + 3}" text-anchor="middle" fill="#111827" font-family="sans-serif" font-size="${EDGE_FONT}">${escapeXml(edge.label)}</text>`)
    }
  }
  for (const node of layoutNodes) {
    if (node.kind === 'heading') {
      parts.push(`<text x="${node.x}" y="${node.y + node.height * 0.7}" fill="#17212B" font-family="sans-serif" font-size="${node.fontSize}" font-weight="700">${escapeXml(node.label)}</text>`)
      continue
    }
    const color = node.actor ? actors[node.actor] : tones[node.tone]
    if (node.kind === 'decision') {
      const points = `${node.x + node.width / 2},${node.y} ${node.x + node.width},${node.y + node.height / 2} ${node.x + node.width / 2},${node.y + node.height} ${node.x},${node.y + node.height / 2}`
      parts.push(`<polygon points="${points}" fill="${color.fill}" stroke="${color.stroke}" stroke-width="2.5"/>`)
    } else if (node.kind === 'continuation') {
      const cut = 34
      const points = `${node.x + cut},${node.y} ${node.x + node.width - cut},${node.y} ${node.x + node.width},${node.y + node.height / 2} ${node.x + node.width - cut},${node.y + node.height} ${node.x + cut},${node.y + node.height} ${node.x},${node.y + node.height / 2}`
      parts.push(`<polygon points="${points}" fill="${color.fill}" stroke="${color.stroke}" stroke-width="2.5"/>`)
    } else {
      const radius = node.kind === 'terminal' ? Math.min(50, node.height / 2) : 12
      parts.push(`<rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="${radius}" fill="${color.fill}" stroke="${color.stroke}" stroke-width="2.5"/>`)
    }
    if (node.actor && node.kind !== 'legend') {
      const actor = actors[node.actor]
      const badgeWidth = Math.max(110, actor.label.length * 10 + 34)
      parts.push(`<rect x="${node.x + 18}" y="${node.y + 14}" width="${badgeWidth}" height="30" rx="15" fill="${actor.fill}" stroke="${actor.stroke}"/>`)
      parts.push(`<text x="${node.x + 18 + badgeWidth / 2}" y="${node.y + 35}" text-anchor="middle" fill="${actor.text}" font-family="sans-serif" font-size="14" font-weight="700">${actor.label}</text>`)
    }
    const topOffset = node.actor ? 72 : node.kind === 'decision' ? 82 : 50
    const lines = wrapText(node.label, Math.max(24, Math.floor(node.width / 11))).slice(0, 6)
    lines.forEach((line, index) => {
      parts.push(`<text x="${node.x + node.width / 2}" y="${node.y + topOffset + index * 24}" text-anchor="middle" fill="${color.text}" font-family="sans-serif" font-size="${node.fontSize}" font-weight="${node.kind === 'terminal' || node.kind === 'legend' ? '700' : '400'}">${escapeXml(line)}</text>`)
    })
  }
  parts.push('</svg>')
  return parts.join('')
}

if (previewPath) writeFileSync(resolve(previewPath), previewSvg(), 'utf8')
if (verticalPreviewPath) {
  writeFileSync(
    resolve(verticalPreviewPath),
    previewSvg(verticalLayout.nodes, verticalLayout.edges, verticalLayout.width, verticalLayout.height),
    'utf8',
  )
}

console.log(JSON.stringify({
  output: outputPath,
  pageCount: 2,
  nodes: nodes.length,
  edges: edges.length,
  nodeOverlaps: 0,
  edgeCardIntersections: 0,
  horizontal: { width: WIDTH, height: HEIGHT },
  vertical: { width: verticalLayout.width, height: verticalLayout.height },
  preview: previewPath ? resolve(previewPath) : null,
  verticalPreview: verticalPreviewPath ? resolve(verticalPreviewPath) : null,
}, null, 2))
