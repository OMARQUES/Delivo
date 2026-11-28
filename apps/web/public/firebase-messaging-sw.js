/* global importScripts, firebase, self, URLSearchParams, URL */
const ORDER_PATH = /^\/pedido\/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const STATIC_PATHS = new Set(['/pedidos', '/loja/pedidos', '/loja/entregadores', '/seguranca'])
const TAG = /^[A-Za-z0-9:_-]{1,180}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DATA_KEYS = [
  'version', 'kind', 'mode', 'urgency', 'topic', 'referenceKind', 'referenceId',
  'orderId', 'reasonCode', 'requiresReturn', 'path', 'tag',
]

const customer = (mode, title = '', body = '') => ({ mode, path: 'CUSTOMER_ORDER', tagPrefix: 'customer-order', title, body })
const storeOrders = (mode, title = '', body = '') => ({ mode, path: '/loja/pedidos', tagPrefix: 'store-order', title, body })
const storeDrivers = (title, body) => ({ mode: 'VISIBLE', path: '/loja/entregadores', tagPrefix: 'store-driver', title, body })

// Keep this catalog closed and local: provider payloads never control visible copy.
const EVENTS = {
  PAYMENT_APPROVED: [customer('VISIBLE', 'Pagamento aprovado', 'Seu pedido foi liberado para a loja.')],
  ORDER_ACCEPTED: [customer('VISIBLE', 'Pedido aceito', 'A loja aceitou seu pedido.')],
  ORDER_PREPARING: [customer('SILENT')],
  ORDER_AMENDMENT_PROPOSED: [customer('VISIBLE', 'Alteração no pedido', 'A loja enviou uma alteração para sua decisão.')],
  ORDER_AMENDMENT_WITHDRAWN: [customer('VISIBLE', 'Alteração retirada', 'A proposta de alteração foi retirada.')],
  ORDER_AMENDMENT_EXPIRED: [
    customer('VISIBLE', 'Alteração expirada', 'O prazo para responder à alteração terminou.'),
    storeOrders('VISIBLE', 'Alteração expirada', 'A proposta de alteração expirou.'),
  ],
  ORDER_READY_FOR_PICKUP: [customer('VISIBLE', 'Pedido pronto', 'Seu pedido está pronto para retirada.')],
  DRIVER_ASSIGNED: [
    customer('VISIBLE', 'Entregador atribuído', 'Um entregador foi atribuído ao pedido.'),
    storeOrders('SILENT'),
  ],
  ORDER_OUT_FOR_DELIVERY: [customer('VISIBLE', 'Pedido a caminho', 'Seu pedido saiu para entrega.')],
  CANCEL_REQUEST_DENIED: [customer('VISIBLE', 'Cancelamento não aprovado', 'A loja não aprovou a solicitação de cancelamento.')],
  ORDER_CANCELLED: [
    customer('VISIBLE', 'Pedido cancelado', 'O pedido foi cancelado.'),
    storeOrders('VISIBLE', 'Pedido cancelado', 'Um pedido ativo foi cancelado.'),
  ],
  REFUND_COMPLETED: [customer('VISIBLE', 'Estorno concluído', 'O estorno do pagamento foi concluído.')],
  REFUND_REVIEW_REQUIRED: [customer('VISIBLE', 'Estorno em análise', 'O estorno precisa de análise. Acompanhe o pedido.')],
  DELIVERY_FAILED: [
    customer('VISIBLE', 'Problema na entrega', 'A entrega não pôde ser concluída.'),
    storeOrders('VISIBLE', 'Falha na entrega', 'Uma entrega requer atenção da loja.'),
  ],
  ORDER_DELIVERED: [customer('VISIBLE', 'Pedido entregue', 'Seu pedido foi entregue.'), storeOrders('SILENT')],
  STORE_ORDER_AVAILABLE: [storeOrders('VISIBLE', 'Novo pedido', 'Há um novo pedido aguardando aceite.')],
  STORE_ORDER_ACCEPTANCE_EXPIRING: [storeOrders('VISIBLE', 'Aceite próximo do prazo', 'Um pedido será cancelado se não for aceito.')],
  CUSTOMER_CANCEL_REQUESTED: [storeOrders('VISIBLE', 'Cancelamento solicitado', 'Um cliente solicitou cancelamento.')],
  AMENDMENT_CUSTOMER_APPROVED: [storeOrders('VISIBLE', 'Alteração aprovada', 'O cliente aprovou a alteração.')],
  AMENDMENT_CUSTOMER_REJECTED: [storeOrders('VISIBLE', 'Alteração rejeitada', 'O cliente rejeitou a alteração.')],
  SPECIFIC_DRIVER_REFUSED: [storeOrders('VISIBLE', 'Entregador recusou', 'O entregador selecionado recusou a entrega.')],
  DRIVER_RELEASED_ASSIGNMENT: [storeOrders('VISIBLE', 'Entrega liberada', 'A entrega ficou sem entregador atribuído.')],
  DRIVER_ARRIVED_STORE: [storeOrders('VISIBLE', 'Entregador chegou', 'O entregador informou chegada à loja.')],
  ORDER_COLLECTED: [storeOrders('SILENT')],
  RETURN_REPORTED_BY_DRIVER: [storeOrders('VISIBLE', 'Devolução informada', 'Confirme a devolução realizada pelo entregador.')],
  DRIVER_LINK_CONFIRMED: [storeDrivers('Entregador vinculado', 'O vínculo com o entregador foi confirmado.')],
  LINK_TERMS_ACCEPTED: [storeDrivers('Termos aceitos', 'O entregador aceitou os termos do vínculo.')],
  LINK_TERMS_REJECTED: [storeDrivers('Termos rejeitados', 'O entregador rejeitou os termos do vínculo.')],
  SHIFT_START_AUTH_ACCEPTED: [storeDrivers('Início autorizado', 'O entregador aceitou a autorização de início.')],
  SHIFT_START_AUTH_REJECTED: [storeDrivers('Início recusado', 'O entregador recusou a autorização de início.')],
  SHIFT_TERMS_ACCEPTED: [storeDrivers('Termos do turno aceitos', 'O entregador aceitou os termos do turno.')],
  SHIFT_TERMS_REJECTED: [storeDrivers('Termos do turno rejeitados', 'O entregador rejeitou os termos do turno.')],
  SHIFT_ENDED_AWAITING_DECISION: [storeDrivers('Turno encerrado', 'Um turno aguarda sua decisão diária.')],
  SHIFT_REACTIVATED: [storeDrivers('Turno reativado', 'O entregador reativou o turno.')],
  // This Web worker does not register DRIVER_WEB, but handles an invalidation
  // fail-closed so stale tagged prompts cannot survive an accidental delivery.
  DRIVER_OFFER_INVALIDATED: [{ mode: 'INVALIDATE', path: '/', tagPrefix: 'driver-offer', title: '', body: '' }],
  // SEC-SESSIONS-01: generic account-security alert for every browser audience. Copy is
  // local (provider payloads never control it) and points only to the security page.
  ACCOUNT_SECURITY_ALERT: [{ mode: 'VISIBLE', path: '/seguranca', tagPrefix: 'security', title: 'Alerta de segurança', body: 'Houve atividade de segurança na sua conta. Revise suas sessões.' }],
}

function allowedPath(path) {
  return typeof path === 'string' && (STATIC_PATHS.has(path) || ORDER_PATH.test(path))
}

function parse(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  if (Object.keys(data).length !== DATA_KEYS.length || DATA_KEYS.some((key) => !(key in data))) return null
  if (data.version !== '1' || !Object.prototype.hasOwnProperty.call(EVENTS, data.kind)) return null
  if (!UUID.test(data.referenceId) || data.orderId !== '' && !UUID.test(data.orderId)) return null
  if ((data.requiresReturn !== 'true' && data.requiresReturn !== 'false') || !TAG.test(data.tag)) return null
  const variants = EVENTS[data.kind]
  const variant = variants.find((candidate) => candidate.mode === data.mode && (
    candidate.path === 'CUSTOMER_ORDER' ? ORDER_PATH.test(data.path) : candidate.path === data.path
  ))
  if (!variant) return null
  if (variant.path === 'CUSTOMER_ORDER' && data.path !== `/pedido/${data.orderId}`) return null
  if (data.tag !== `${variant.tagPrefix}:${data.referenceKind}:${data.referenceId}`) return null
  if (data.mode !== 'INVALIDATE' && !allowedPath(data.path)) return null
  return { data, variant }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const path = event.notification.data?.path
  if (!allowedPath(path)) return
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const current = windows.find((client) => {
      try { return new URL(client.url).origin === self.location.origin } catch { return false }
    })
    if (current) {
      if (new URL(current.url).pathname !== path && typeof current.navigate === 'function') {
        await current.navigate(self.location.origin + path)
      }
      await current.focus()
      return
    }
    await self.clients.openWindow(self.location.origin + path)
  })())
})

importScripts('https://www.gstatic.com/firebasejs/12.15.0/firebase-app-compat.js')
importScripts('https://www.gstatic.com/firebasejs/12.15.0/firebase-messaging-compat.js')

const params = new URLSearchParams(self.location.search)
const config = {
  apiKey: params.get('apiKey') || '',
  projectId: params.get('projectId') || '',
  messagingSenderId: params.get('messagingSenderId') || '',
  appId: params.get('appId') || '',
}

if (Object.values(config).every(Boolean)) {
  firebase.initializeApp(config)
  firebase.messaging().onBackgroundMessage(async (payload) => {
    const parsed = parse(payload?.data)
    if (!parsed) return
    const { data, variant } = parsed
    if (variant.mode === 'SILENT') return
    if (variant.mode === 'INVALIDATE') {
      const notifications = await self.registration.getNotifications({ tag: data.tag })
      notifications.filter((notification) => notification.tag === data.tag).forEach((notification) => notification.close())
      return
    }
    let body = variant.body
    if (data.kind === 'ORDER_CANCELLED' && data.reasonCode === 'PAYMENT_EXPIRED') {
      body = 'O prazo de pagamento terminou e o pedido foi cancelado.'
    } else if (data.kind === 'ORDER_CANCELLED' && data.reasonCode === 'PAYMENT_REJECTED') {
      body = 'O pagamento não foi aprovado e o pedido foi cancelado.'
    }
    await self.registration.showNotification(variant.title, {
      body,
      tag: data.tag,
      data: { path: data.path },
    })
  })
}
