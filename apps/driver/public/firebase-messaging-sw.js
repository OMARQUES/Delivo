/* global importScripts, firebase, self, URLSearchParams */
// Service worker do FCM (background). Config duplicada por necessidade - SW não lê import.meta.env.
// Os valores públicos do Firebase NÃO são segredos. Preencha ao configurar o Firebase (ver README).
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
  const messaging = firebase.messaging()
  messaging.onBackgroundMessage((payload) => {
    self.registration.showNotification(payload.notification?.title ?? 'Nova entrega!', {
      body: payload.notification?.body ?? '',
      tag: payload.data?.tag,
      data: payload.data,
    })
  })
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const path = event.notification.data?.path
  if (path !== '/entregas') return
  event.waitUntil(self.clients.openWindow(self.location.origin + path))
})
