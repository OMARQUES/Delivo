/* global importScripts, firebase, self, URLSearchParams, URL */
const PATHS = new Set(['/', '/entregas', '/lojas', '/vagas', '/seguranca'])
const TAG = /^[A-Za-z0-9:_-]{1,180}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DATA_KEYS = ['version', 'kind', 'mode', 'urgency', 'topic', 'referenceKind', 'referenceId', 'orderId', 'reasonCode', 'requiresReturn', 'path', 'tag']
const visible = (path, tagPrefix, title, body) => ({ mode: 'VISIBLE', path, tagPrefix, title, body })
const invalid = (path, tagPrefix) => ({ mode: 'INVALIDATE', path, tagPrefix, title: '', body: '' })
const EVENTS = {
  DRIVER_OFFER: visible('/', 'driver-offer', 'Nova entrega', 'Há uma nova oferta de entrega.'),
  DRIVER_OFFER_INVALIDATED: invalid('/', 'driver-offer'),
  DRIVER_SLOT_OFFER: visible('/vagas', 'driver-vacancy', 'Nova vaga', 'Há uma nova vaga de entregador.'),
  DRIVER_SLOT_OFFER_INVALIDATED: invalid('/vagas', 'driver-vacancy'),
  ASSIGNMENT_RELEASED: visible('/entregas', 'driver-delivery', 'Entrega removida', 'Você foi removido de uma entrega ativa.'),
  ORDER_READY_FOR_PICKUP: visible('/entregas', 'driver-delivery', 'Pedido pronto', 'O pedido está pronto para coleta.'),
  ORDER_CANCELLED: visible('/entregas', 'driver-delivery', 'Pedido cancelado', 'O pedido foi cancelado.'),
  RETURN_CONFIRMED: visible('/entregas', 'driver-delivery', 'Devolução confirmada', 'A loja confirmou a devolução e a compensação.'),
  STORE_INVITATION_RECEIVED: visible('/lojas', 'driver-link', 'Convite de loja', 'Uma loja convidou você para um vínculo.'),
  LINK_TERMS_PROPOSED: visible('/lojas', 'driver-link', 'Novos termos', 'Uma loja enviou termos para sua decisão.'),
  DRIVER_LINK_REMOVED: visible('/lojas', 'driver-link', 'Vínculo removido', 'Uma loja removeu seu vínculo.'),
  SHIFT_START_AUTH_REQUESTED: visible('/lojas', 'driver-link', 'Autorizar início', 'A loja solicitou autorização para iniciar o turno.'),
  SHIFT_START_AUTH_INVALIDATED: invalid('/lojas', 'driver-link'),
  ACTIVE_SHIFT_TERMS_PROPOSED: visible('/lojas', 'driver-link', 'Alteração no turno', 'A loja enviou novos termos para o turno.'),
  ACTIVE_SHIFT_TERMS_INVALIDATED: invalid('/lojas', 'driver-link'),
  SHIFT_DAILY_APPROVED: visible('/lojas', 'driver-link', 'Turno aprovado', 'A loja aprovou o fechamento diário.'),
  SHIFT_DAILY_REJECTED: visible('/lojas', 'driver-link', 'Turno rejeitado', 'A loja rejeitou o fechamento diário.'),
  SHIFT_REACTIVATION_AVAILABLE: visible('/lojas', 'driver-link', 'Turno pode ser reativado', 'A loja liberou a reativação do turno.'),
  SHIFT_RELEASED_BY_STORE: visible('/lojas', 'driver-link', 'Turno encerrado pela loja', 'A loja liberou você do turno.'),
  // SEC-SESSIONS-01: generic account-security alert. Local copy pointing to the security page.
  ACCOUNT_SECURITY_ALERT: visible('/seguranca', 'security', 'Alerta de segurança', 'Houve atividade de segurança na sua conta. Revise suas sessões.'),
}

function parse(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  if (Object.keys(data).length !== DATA_KEYS.length || DATA_KEYS.some((key) => !(key in data))) return null
  const event = EVENTS[data.kind]
  if (data.version !== '1' || !event || data.mode !== event.mode || data.path !== event.path) return null
  if (!UUID.test(data.referenceId) || data.orderId !== '' && !UUID.test(data.orderId)) return null
  if (!PATHS.has(data.path) || !TAG.test(data.tag) || !['true', 'false'].includes(data.requiresReturn)) return null
  if (data.tag !== `${event.tagPrefix}:${data.referenceKind}:${data.referenceId}`) return null
  return { data, event }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const path = event.notification.data?.path
  if (!PATHS.has(path)) return
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const current = windows.find((client) => { try { return new URL(client.url).origin === self.location.origin } catch { return false } })
    if (current) {
      if (new URL(current.url).pathname !== path && typeof current.navigate === 'function') await current.navigate(self.location.origin + path)
      await current.focus(); return
    }
    await self.clients.openWindow(self.location.origin + path)
  })())
})

importScripts('https://www.gstatic.com/firebasejs/12.15.0/firebase-app-compat.js')
importScripts('https://www.gstatic.com/firebasejs/12.15.0/firebase-messaging-compat.js')
const params = new URLSearchParams(self.location.search)
const config = { apiKey: params.get('apiKey') || '', projectId: params.get('projectId') || '', messagingSenderId: params.get('messagingSenderId') || '', appId: params.get('appId') || '' }
if (Object.values(config).every(Boolean)) {
  firebase.initializeApp(config)
  firebase.messaging().onBackgroundMessage(async (payload) => {
    const parsed = parse(payload?.data)
    if (!parsed) return
    const { data, event } = parsed
    if (event.mode === 'INVALIDATE') {
      const notifications = await self.registration.getNotifications({ tag: data.tag })
      notifications.filter((item) => item.tag === data.tag).forEach((item) => item.close())
      return
    }
    const body = data.kind === 'ORDER_CANCELLED' && data.requiresReturn === 'true'
      ? 'O pedido foi cancelado. Faça a devolução à loja.' : event.body
    await self.registration.showNotification(event.title, { body, tag: data.tag, data: { path: data.path } })
  })
}
