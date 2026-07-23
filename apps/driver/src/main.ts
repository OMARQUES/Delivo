import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import { router } from './router'
import { eraseLegacyAuthStorage, useAuthStore, wireAuthToApi } from './stores/auth'
import './style.css'

async function bootstrap() {
  const app = createApp(App)
  app.use(createPinia())
  eraseLegacyAuthStorage()
  wireAuthToApi()
  await useAuthStore().restore()
  app.use(router)
  app.mount('#app')
}

void bootstrap()
