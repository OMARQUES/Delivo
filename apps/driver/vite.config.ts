import { operationalPollingIntervalMs } from '@delivery/shared/polling'
import { assertStagingPublicEnv } from '@delivery/shared/staging-env'
import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  assertStagingPublicEnv(mode, env, {
    VITE_PUBLIC_WEB_URL: 'workers-url',
    VITE_TURNSTILE_SITE_KEY: 'non-empty',
    VITE_OPERATIONAL_POLL_INTERVAL_MS: 'non-empty',
  })
  operationalPollingIntervalMs(env.VITE_OPERATIONAL_POLL_INTERVAL_MS)
  return {
    plugins: [vue(), tailwindcss()],
    server: {
      proxy: {
        '/api': {
          target: 'http://localhost:8787',
          changeOrigin: false,
          rewrite: (path) => path.slice(4) || '/',
          headers: { 'x-delivery-local-client': 'DRIVER_WEB' },
        },
      },
    },
  }
})
