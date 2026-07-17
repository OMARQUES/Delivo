/* global importScripts, firebase, self, URLSearchParams */
importScripts('https://www.gstatic.com/firebasejs/10.13.0/firebase-app-compat.js')
importScripts('https://www.gstatic.com/firebasejs/10.13.0/firebase-messaging-compat.js')

const params = new URLSearchParams(self.location.search)
const config = {
  apiKey: params.get('apiKey') || 'FILL_ME',
  projectId: params.get('projectId') || 'FILL_ME',
  messagingSenderId: params.get('messagingSenderId') || 'FILL_ME',
  appId: params.get('appId') || 'FILL_ME',
}
if (config.apiKey !== 'FILL_ME') {
  firebase.initializeApp(config)
  firebase.messaging().onBackgroundMessage((payload) => {
    self.registration.showNotification(payload.notification?.title ?? 'Atualização do pedido', {
      body: payload.notification?.body ?? '', tag: payload.data?.tag, data: payload.data,
    })
  })
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const path = event.notification.data?.path
  if (path !== '/loja/pedidos') return
  event.waitUntil(self.clients.openWindow(self.location.origin + path))
})
