/* global importScripts, firebase, self, URLSearchParams, URL */
const ALLOWED_PATH = '/loja/pedidos'
const NOTIFICATIONS = {
  ORDER_CANCELLED: {
    title: 'Pedido cancelado',
    body: 'O pedido foi cancelado.',
    returnBody: 'O pedido foi cancelado. Faça a devolução à loja.',
  },
  DRIVER_OFFER: {
    title: 'Nova entrega disponível',
    body: 'Há uma nova entrega aguardando sua resposta.',
  },
}
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const path = event.notification.data?.path
  if (path !== ALLOWED_PATH) return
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
  firebase.messaging().onBackgroundMessage((payload) => {
    const data = payload?.data ?? {}
    const copy = NOTIFICATIONS[data.kind]
    if (!copy) return
    const body = data.kind === 'ORDER_CANCELLED' && data.requiresReturn === 'true'
      ? copy.returnBody
      : copy.body
    self.registration.showNotification(copy.title || 'Atualização do pedido', {
      body: body || '',
      tag: typeof data.tag === 'string' ? data.tag : undefined,
      data: { path: data.path === ALLOWED_PATH ? ALLOWED_PATH : '' },
    })
  })
}
