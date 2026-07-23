// Test stub for the `cloudflare:workers` runtime module. The workerd runtime provides
// the real WorkerEntrypoint at dev/deploy; node vitest only needs an importable base so
// modules that declare entrypoints can load. Entrypoint behavior is covered by testing
// the underlying app instances directly.
export class WorkerEntrypoint<Env = unknown> {
  constructor(public ctx: ExecutionContext, public env: Env) {}
}
