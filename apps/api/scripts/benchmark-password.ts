/**
 * SEC-PASSWORD-01: benchmark não-CI do custo real do hash (PBKDF2/600k).
 *
 * Usa um pepper aleatório efêmero, aquece 2x, mede 10 hashes e 10 verifies sequenciais
 * com os parâmetros reais de produção e imprime apenas contagem + median/p95 em ms.
 * Sai com código != 0 se qualquer p95 for >= 1000 ms (guia geral OWASP de 1 s). Nunca
 * imprime pepper, senha, salt, hash ou amostras individuais.
 */

import { hashPassword, verifyPassword } from '../src/lib/password'
import { resolvePasswordHashConfig, PASSWORD_CURRENT_ITERATIONS } from '../src/security/password-config'

const SAMPLES = 10
const P95_LIMIT_MS = 1000

function toB64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function percentile(sorted: number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, index)]!
}

function stats(samples: number[]): { median: number; p95: number } {
  const sorted = [...samples].sort((a, b) => a - b)
  return { median: percentile(sorted, 50), p95: percentile(sorted, 95) }
}

async function main(): Promise<void> {
  // Pepper efêmero: nunca reutiliza um segredo real e nunca é impresso.
  const config = resolvePasswordHashConfig(toB64url(crypto.getRandomValues(new Uint8Array(32))))
  const password = `benchmark-${toB64url(crypto.getRandomValues(new Uint8Array(12)))}`

  // Warm-up (descartado).
  const warm = await hashPassword(password, config)
  await verifyPassword(password, warm, config)
  await hashPassword(password, config)

  const hashSamples: number[] = []
  const stored: string[] = []
  for (let i = 0; i < SAMPLES; i += 1) {
    const start = performance.now()
    stored.push(await hashPassword(password, config))
    hashSamples.push(performance.now() - start)
  }

  const verifySamples: number[] = []
  for (let i = 0; i < SAMPLES; i += 1) {
    const start = performance.now()
    await verifyPassword(password, stored[i]!, config)
    verifySamples.push(performance.now() - start)
  }

  const hash = stats(hashSamples)
  const verify = stats(verifySamples)
  const round = (n: number) => Math.round(n)
  const pass = hash.p95 < P95_LIMIT_MS && verify.p95 < P95_LIMIT_MS

  console.log(
    `password_benchmark=${pass ? 'PASS' : 'FAIL'} iterations=${PASSWORD_CURRENT_ITERATIONS} samples=${SAMPLES} `
    + `hash_median_ms=${round(hash.median)} hash_p95_ms=${round(hash.p95)} `
    + `verify_median_ms=${round(verify.median)} verify_p95_ms=${round(verify.p95)}`,
  )
  if (!pass) process.exitCode = 1
}

main().catch(() => {
  console.error('password_benchmark=FAIL failureClass=UNEXPECTED')
  process.exitCode = 1
})
