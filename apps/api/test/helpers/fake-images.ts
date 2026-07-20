import { detectImageType } from '../../src/uploads/image-normalizer'

/** Bytes de saída canônica default: cabeçalho WebP + marcador determinístico. */
export const FAKE_WEBP_OUTPUT = new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0xca, 0xfe])

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) { chunks.push(value); total += value.byteLength }
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) { out.set(c, offset); offset += c.byteLength }
  return out
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(bytes); controller.close() },
  })
}

/**
 * Fake do binding Cloudflare Images para testes de rota/serviço. `info` consome o stream,
 * detecta o formato real (mesma lógica de magic bytes) e devolve dimensões default; a
 * transformação devolve sempre um WebP canônico determinístico — nunca os bytes de origem.
 */
export function fakeImages(config: {
  info?: Partial<{ format: string; fileSize: number; width: number; height: number }>
  output?: Uint8Array
  infoError?: unknown
  transformError?: unknown
} = {}): ImagesBinding {
  const output = config.output ?? FAKE_WEBP_OUTPUT
  const binding = {
    info: async (stream: ReadableStream<Uint8Array>) => {
      const bytes = await readAll(stream)
      if (config.infoError) throw config.infoError
      const detected = detectImageType(bytes)
      return {
        format: config.info?.format ?? detected ?? 'application/octet-stream',
        fileSize: config.info?.fileSize ?? bytes.byteLength,
        width: config.info?.width ?? 100,
        height: config.info?.height ?? 100,
      }
    },
    input: (stream: ReadableStream<Uint8Array>) => ({
      transform: () => ({
        output: async () => {
          await readAll(stream)
          if (config.transformError) throw config.transformError
          return {
            image: () => streamOf(output),
            response: () => new Response(output as unknown as BodyInit),
            contentType: () => 'image/webp',
          }
        },
      }),
    }),
  }
  return binding as unknown as ImagesBinding
}
