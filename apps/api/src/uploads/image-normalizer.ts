/**
 * SEC-UPLOAD-01: filtro central e fail-closed de imagem de usuário.
 *
 * Ordem de portões independentes (declared MIME sozinho nunca autoriza):
 *   1. Content-Type declarado allowlistado (checagem barata inicial);
 *   2. assinatura de bytes (magic) concorda com o declarado;
 *   3. `.info()` do decodificador gerenciado: formato e dimensões coerentes;
 *   4. transform decodifica + reencoda para WebP still canônico;
 *   5. saída lida por um leitor limitado (rejeita, nunca trunca).
 * Os bytes originais nunca são retornados nem persistidos; mensagens/códigos do
 * provedor nunca vazam para chamador ou log.
 */

import { MAX_IMAGE_AREA, MAX_IMAGE_AXIS, UPLOAD_POLICIES } from './config'
import type { UploadKind } from './config'

export type DetectedImageType = 'image/jpeg' | 'image/png' | 'image/webp'
export type CanonicalImageType = 'image/webp'

export type UploadFailureClass =
  | 'INVALID_IMAGE'
  | 'IMAGE_TOO_LARGE'
  | 'IMAGE_PROCESSOR_UNAVAILABLE'
  | 'QUOTA_EXCEEDED'
  | 'STORAGE_UNAVAILABLE'

export type UploadErrorStatus = 400 | 409 | 413 | 503

/** Erro sanitizado do boundary de upload: só classe + status estáveis, sem detalhe do provedor. */
export class UploadError extends Error {
  readonly failureClass: UploadFailureClass
  readonly status: UploadErrorStatus
  constructor(failureClass: UploadFailureClass, status: UploadErrorStatus, message: string) {
    super(message)
    this.name = 'UploadError'
    this.failureClass = failureClass
    this.status = status
  }
}

export const invalidImageError = () =>
  new UploadError('INVALID_IMAGE', 400, 'Envie uma imagem JPEG, PNG ou WebP válida')
export const imageTooLargeError = () =>
  new UploadError('IMAGE_TOO_LARGE', 413, 'A imagem excede os limites permitidos')
export const imageProcessorUnavailableError = () =>
  new UploadError('IMAGE_PROCESSOR_UNAVAILABLE', 503, 'Não foi possível processar a imagem; tente novamente')
export const quotaExceededError = () =>
  new UploadError('QUOTA_EXCEEDED', 409, 'Limite de armazenamento da loja atingido')
export const storageUnavailableError = () =>
  new UploadError('STORAGE_UNAVAILABLE', 503, 'Não foi possível salvar a imagem; tente novamente')

/** Código do Cloudflare Images para "entrada não é uma imagem" (rejeição do decodificador). */
const IMAGES_NOT_AN_IMAGE_CODE = 9412

const ALLOWED_DECLARED: Record<string, DetectedImageType> = {
  'image/jpeg': 'image/jpeg',
  'image/png': 'image/png',
  'image/webp': 'image/webp',
}

/** Normaliza o Content-Type declarado (remove parâmetros, baixa caixa). */
function normalizeDeclaredType(declared: string | undefined): DetectedImageType | null {
  if (!declared) return null
  const base = declared.split(';', 1)[0]!.trim().toLowerCase()
  return ALLOWED_DECLARED[base] ?? null
}

function startsWith(bytes: Uint8Array, sig: number[], offset = 0): boolean {
  if (bytes.length < offset + sig.length) return false
  for (let i = 0; i < sig.length; i += 1) {
    if (bytes[offset + i] !== sig[i]) return false
  }
  return true
}

/**
 * Detecção por assinatura (magic bytes), nunca por extensão/nome. Retorna o tipo real
 * ou `null` quando a sequência não é um JPEG/PNG/WebP reconhecível.
 */
export function detectImageType(bytes: Uint8Array): DetectedImageType | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  // WebP: 'RIFF' <4 bytes tamanho> 'WEBP'
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp'
  return null
}

export type ImageProcessor = {
  info(bytes: ArrayBuffer): Promise<{ format: string; fileSize: number; width: number; height: number }>
  transform(bytes: ArrayBuffer, options: {
    width: number
    height: number
    fit: 'scale-down'
    format: 'image/webp'
    quality: 85 | 100
    anim: false
  }): Promise<ReadableStream<Uint8Array>>
}

export type NormalizedImage = {
  bytes: ArrayBuffer
  contentType: CanonicalImageType
  sizeBytes: number
  sourceWidth: number
  sourceHeight: number
}

function isDecoderRejection(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { code?: unknown }).code === IMAGES_NOT_AN_IMAGE_CODE
}

/** Lê o stream de saída com teto rígido: rejeita (nunca trunca) e cancela o leitor ao exceder. */
async function readBoundedOutput(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw imageTooLargeError()
      }
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    if (error instanceof UploadError) throw error
    // Falha de stream do provedor: classe sanitizada, sem detalhe.
    throw imageProcessorUnavailableError()
  }
  if (total === 0) throw imageProcessorUnavailableError()
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/**
 * Valida e normaliza um upload de usuário para um WebP still canônico. Lança `UploadError`
 * sanitizado em qualquer falha; nunca retorna os bytes de origem.
 */
export async function normalizeUserImage(input: {
  processor: ImageProcessor
  kind: UploadKind
  declaredContentType: string | undefined
  rawBytes: ArrayBuffer
}): Promise<NormalizedImage> {
  const policy = UPLOAD_POLICIES[input.kind]

  // Portão 1: Content-Type declarado allowlistado.
  const declared = normalizeDeclaredType(input.declaredContentType)
  if (!declared) throw invalidImageError()

  // Portão de tamanho bruto (limite antes de qualquer alocação/decodificação).
  const rawView = new Uint8Array(input.rawBytes)
  if (rawView.byteLength === 0 || rawView.byteLength > policy.rawMaxBytes) throw imageTooLargeError()

  // Portão 2: assinatura de bytes concorda com o declarado.
  const detected = detectImageType(rawView)
  if (detected === null || detected !== declared) throw invalidImageError()

  // Portão 3: decodificador gerenciado (formato + dimensões).
  let info: { format: string; fileSize: number; width: number; height: number }
  try {
    info = await input.processor.info(input.rawBytes)
  } catch (error) {
    throw isDecoderRejection(error) ? invalidImageError() : imageProcessorUnavailableError()
  }
  if (info.format !== declared) throw invalidImageError()
  const { width, height } = info
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw invalidImageError()
  }
  if (width > MAX_IMAGE_AXIS || height > MAX_IMAGE_AXIS || width * height > MAX_IMAGE_AREA) {
    throw imageTooLargeError()
  }

  // Portão 4: decode + reencode para WebP still canônico (nunca faz upscale: scale-down).
  let outputStream: ReadableStream<Uint8Array>
  try {
    outputStream = await input.processor.transform(input.rawBytes, {
      width: policy.maxWidth,
      height: policy.maxHeight,
      fit: 'scale-down',
      format: 'image/webp',
      quality: policy.quality,
      anim: false,
    })
  } catch {
    throw imageProcessorUnavailableError()
  }

  // Portão 5: leitor limitado sobre a saída canônica.
  const bytes = await readBoundedOutput(outputStream, policy.outputMaxBytes)
  // Portão 6: a saída precisa ser realmente WebP. Um processor comprometido/fake não pode
  // fazer bytes não-WebP serem persistidos e servidos como `image/webp`.
  if (detectImageType(bytes) !== 'image/webp') throw imageProcessorUnavailableError()
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  return {
    bytes: buffer,
    contentType: 'image/webp',
    sizeBytes: bytes.byteLength,
    sourceWidth: width,
    sourceHeight: height,
  }
}

/**
 * Adaptador do binding Cloudflare Images. Cria um stream fresco por chamada (streams são
 * de consumo único) e não loga/repassa mensagem ou código de `ImagesError`.
 */
export function createCloudflareImageProcessor(images: ImagesBinding): ImageProcessor {
  const streamOf = (bytes: ArrayBuffer): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes))
        controller.close()
      },
    })

  return {
    async info(bytes): Promise<{ format: string; fileSize: number; width: number; height: number }> {
      const result = await images.info(streamOf(bytes))
      if (!('width' in result)) {
        // Variante sem largura/altura (ex.: SVG): sinaliza formato não suportado ao normalizador.
        return { format: result.format, fileSize: 0, width: 0, height: 0 }
      }
      return { format: result.format, fileSize: result.fileSize, width: result.width, height: result.height }
    },
    async transform(bytes, options) {
      const result = await images
        .input(streamOf(bytes))
        .transform({ width: options.width, height: options.height, fit: options.fit })
        .output({ format: options.format, quality: options.quality, anim: options.anim })
      // O provedor precisa confirmar a saída como WebP; caso contrário, tratamos como
      // indisponibilidade do processor (nunca servir bytes não canônicos).
      if (result.contentType() !== 'image/webp') throw imageProcessorUnavailableError()
      return result.image()
    },
  }
}
