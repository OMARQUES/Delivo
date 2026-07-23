import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import { router } from './router'
import { eraseLegacyAuthStorage, useAuthStore, wireAuthToApi } from './stores/auth'
import './style.css'

async function bootstrap() {
  const app = createApp(App)
  app.use(createPinia())
  // Erase any pre-cookie persisted auth, wire the memory-only client + coordinator, then
  // attempt one restore so an authenticated reload does not flash the login redirect.
  eraseLegacyAuthStorage()
  wireAuthToApi()
  await useAuthStore().restore()
  app.use(router)
  app.mount('#app')
}

void bootstrap()
