import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Test files share one physical Postgres db; running them in parallel lets one
  // file's TRUNCATE wipe another's rows mid-test. Run files sequentially.
  test: { environment: 'node', globals: true, fileParallelism: false },
  resolve: {
    alias: {
      // The workerd runtime provides this at dev/deploy; node vitest uses a stub.
      'cloudflare:workers': fileURLToPath(new URL('./test/stubs/cloudflare-workers.ts', import.meta.url)),
    },
  },
})
