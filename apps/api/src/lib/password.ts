/**
 * SEC-PASSWORD-01: primitivo de senha peppered e versionado.
 *
 * Formato: `pwd$v1$pbkdf2-sha256$<iterations>$p1$<saltB64url>$<macB64url>`.
 * Deriva PBKDF2-HMAC-SHA-256 dos bytes UTF-8 NFC da senha + salt aleatório, então
 * armazena `HMAC-SHA-256(pepper, pbkdf2Output)`. Um hash malformado/insuportado executa
 * uma derivação dummy antes de retornar inválido, para não criar um caminho de timing
 * barato. `needsRehash` só é verdadeiro para um hash válido cujo custo é menor que o atual.
 */

import { pbkdf2 as nodePbkdf2 } from 'node:crypto'

import {
  PASSWORD_MAC_BYTES,
  PASSWORD_PBKDF2_OUTPUT_BYTES,
  PASSWORD_SALT_BYTES,
  type PasswordHashConfig,
} from '../security/password-config'

export type PasswordVerification = Readonly<{
  valid: boolean
  needsRehash: boolean
}>

const ALGORITHM = 'pbkdf2-sha256'

function toB64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Decodifica base64url canônico para bytes com comprimento exato, ou null se inválido. */
function decodeExact(value: string, expectedLength: number): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null
  let binary: string
  try {
    binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
  } catch {
    return null
  }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  if (bytes.byteLength !== expectedLength) return null
  let reBin = ''
  for (const b of bytes) reBin += String.fromCharCode(b)
  const canonical = btoa(reBin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return canonical === value ? bytes : null
}

function nfcBytes(password: string): Uint8Array {
  return new TextEncoder().encode(password.normalize('NFC'))
}

async function pbkdf2(passwordBytes: Uint8Array, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  // Workers WebCrypto rejects PBKDF2 above 100k iterations. `node:crypto` is a
  // native Workers API under `nodejs_compat` and preserves the approved 600k
  // work factor without changing the stored format.
  return new Promise((resolve, reject) => {
    nodePbkdf2(passwordBytes, salt, iterations, PASSWORD_PBKDF2_OUTPUT_BYTES, 'sha256', (error, derived) => {
      if (error) reject(error)
      else resolve(Uint8Array.from(derived))
    })
  })
}

async function importPepperKey(pepper: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', pepper as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

async function macOf(pepper: Uint8Array, pbkdf2Output: Uint8Array): Promise<Uint8Array> {
  const key = await importPepperKey(pepper)
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, pbkdf2Output as BufferSource))
}

export async function hashPassword(password: string, config: PasswordHashConfig): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(PASSWORD_SALT_BYTES))
  const derived = await pbkdf2(nfcBytes(password), salt, config.currentIterations)
  const mac = await macOf(config.pepper, derived)
  return `pwd$v1$${ALGORITHM}$${config.currentIterations}$${config.pepperVersion}$${toB64url(salt)}$${toB64url(mac)}`
}

type ParsedHash = { iterations: number; salt: Uint8Array; mac: Uint8Array }

/** Parseia um hash suportado, ou null se malformado/insuportado (⇒ caminho dummy). */
function parseStoredHash(stored: string, config: PasswordHashConfig): ParsedHash | null {
  const parts = stored.split('$')
  if (parts.length !== 7) return null
  const [scheme, version, algorithm, iterStr, pepperVersion, saltB64, macB64] = parts
  if (scheme !== 'pwd' || version !== 'v1' || algorithm !== ALGORITHM) return null
  if (pepperVersion !== config.pepperVersion) return null
  if (!/^[0-9]+$/.test(iterStr!)) return null
  const iterations = Number(iterStr)
  if (!Number.isInteger(iterations)
    || iterations < config.minimumAcceptedIterations
    || iterations > config.maximumAcceptedIterations) return null
  const salt = decodeExact(saltB64!, PASSWORD_SALT_BYTES)
  const mac = decodeExact(macB64!, PASSWORD_MAC_BYTES)
  if (!salt || !mac) return null
  return { iterations, salt, mac }
}

/**
 * Executa uma derivação PBKDF2 real de trabalho constante e descarta o resultado.
 * Usado para hashes malformados, para não expor um caminho de verificação barato.
 */
export async function performDummyPasswordVerification(password: string, config: PasswordHashConfig): Promise<void> {
  const salt = new Uint8Array(PASSWORD_SALT_BYTES)
  await pbkdf2(nfcBytes(password), salt, config.currentIterations)
}

export async function verifyPassword(
  password: string,
  stored: string,
  config: PasswordHashConfig,
): Promise<PasswordVerification> {
  const parsed = parseStoredHash(stored, config)
  if (!parsed) {
    await performDummyPasswordVerification(password, config)
    return { valid: false, needsRehash: false }
  }
  const derived = await pbkdf2(nfcBytes(password), parsed.salt, parsed.iterations)
  const key = await importPepperKey(config.pepper)
  const valid = await crypto.subtle.verify('HMAC', key, parsed.mac as BufferSource, derived as BufferSource)
  return { valid, needsRehash: valid && parsed.iterations < config.currentIterations }
}
