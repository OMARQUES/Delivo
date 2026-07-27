import { describe, expect, it, vi } from 'vitest'
import {
  UploadError,
  createCloudflareImageProcessor,
  detectImageType,
  normalizeUserImage,
} from '../src/uploads/image-normalizer'
import type { ImageProcessor } from '../src/uploads/image-normalizer'

// --- byte fixtures -----------------------------------------------------------

function withSignature(sig: number[], totalLen = 64): Uint8Array {
  const bytes = new Uint8Array(totalLen)
  bytes.set(sig, 0)
  return bytes
}
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG_SIG = [0xff, 0xd8, 0xff, 0xe0]
function webpBytes(totalLen = 64): Uint8Array {
  const b = new Uint8Array(totalLen)
  b.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  b.set([0x57, 0x45, 0x42, 0x50], 8) // WEBP
  return b
}
const png = () => withSignature(PNG_SIG)
const jpeg = () => withSignature(JPEG_SIG)
const bufOf = (u8: Uint8Array): ArrayBuffer => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer

function streamFrom(chunks: Uint8Array[], throwAfter?: number): ReadableStream<Uint8Array> {
  let i = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (throwAfter !== undefined && i === throwAfter) {
        controller.error(new Error('stream boom'))
        return
      }
      if (i < chunks.length) {
        controller.enqueue(chunks[i]!)
        i += 1
      } else {
        controller.close()
      }
    },
  })
}

type FakeOpts = {
  info?: { format: string; fileSize: number; width: number; height: number }
  infoError?: unknown
  output?: Uint8Array[]
  outputStreamThrowAfter?: number
  transformError?: unknown
}

function fakeProcessor(opts: FakeOpts) {
  const infoSpy = vi.fn<ImageProcessor['info']>(async () => {
    if (opts.infoError) throw opts.infoError
    return opts.info ?? { format: 'image/jpeg', fileSize: 10, width: 100, height: 100 }
  })
  const transformSpy = vi.fn<ImageProcessor['transform']>(async () => {
    if (opts.transformError) throw opts.transformError
    return streamFrom(opts.output ?? [webpBytes(16)], opts.outputStreamThrowAfter)
  })
  const processor: ImageProcessor = { info: infoSpy, transform: transformSpy }
  return { processor, infoSpy, transformSpy }
}

async function expectUpload(promise: Promise<unknown>, failureClass: string, status: number) {
  const err = await promise.then(() => undefined, (e: unknown) => e)
  expect(err).toBeInstanceOf(UploadError)
  expect((err as UploadError).failureClass).toBe(failureClass)
  expect((err as UploadError).status).toBe(status)
}

// --- detectImageType ---------------------------------------------------------

describe('detectImageType', () => {
  it('detects full PNG/JPEG/WebP signatures', () => {
    expect(detectImageType(png())).toBe('image/png')
    expect(detectImageType(jpeg())).toBe('image/jpeg')
    expect(detectImageType(webpBytes())).toBe('image/webp')
  })

  it('rejects truncated, foreign, and empty byte sequences', () => {
    expect(detectImageType(new Uint8Array([0x89, 0x50]))).toBeNull() // truncated PNG
    expect(detectImageType(withSignature([0x47, 0x49, 0x46, 0x38]))).toBeNull() // GIF
    expect(detectImageType(withSignature([0x25, 0x50, 0x44, 0x46]))).toBeNull() // PDF
    expect(detectImageType(withSignature([0x50, 0x4b, 0x03, 0x04]))).toBeNull() // ZIP
    expect(detectImageType(withSignature([0x3c, 0x73, 0x76, 0x67]))).toBeNull() // <svg
    expect(detectImageType(withSignature([0x3c, 0x21, 0x44, 0x4f]))).toBeNull() // <!DO
    expect(detectImageType(new Uint8Array(0))).toBeNull()
    // RIFF header without WEBP fourcc must not pass.
    const riffOnly = new Uint8Array(64); riffOnly.set([0x52, 0x49, 0x46, 0x46], 0)
    expect(detectImageType(riffOnly)).toBeNull()
  })
})

// --- cheap gates (no processor call) ----------------------------------------

describe('normalizeUserImage cheap gates', () => {
  it('rejects a missing or unsupported declared content type before touching the processor', async () => {
    const { processor, infoSpy } = fakeProcessor({})
    await expectUpload(
      normalizeUserImage({ processor, kind: 'STORE_LOGO', declaredContentType: undefined, rawBytes: bufOf(png()) }),
      'INVALID_IMAGE', 400,
    )
    await expectUpload(
      normalizeUserImage({ processor, kind: 'STORE_LOGO', declaredContentType: 'image/gif', rawBytes: bufOf(png()) }),
      'INVALID_IMAGE', 400,
    )
    expect(infoSpy).not.toHaveBeenCalled()
  })

  it('rejects a declared type that disagrees with the byte signature', async () => {
    const { processor, infoSpy } = fakeProcessor({})
    await expectUpload(
      normalizeUserImage({ processor, kind: 'STORE_LOGO', declaredContentType: 'image/jpeg', rawBytes: bufOf(png()) }),
      'INVALID_IMAGE', 400,
    )
    expect(infoSpy).not.toHaveBeenCalled()
  })

  it('accepts a parameterized/upper-case declared type that matches the signature', async () => {
    const { processor } = fakeProcessor({ info: { format: 'image/png', fileSize: 9, width: 10, height: 10 } })
    const result = await normalizeUserImage({
      processor, kind: 'STORE_LOGO', declaredContentType: 'IMAGE/PNG; charset=binary', rawBytes: bufOf(png()),
    })
    expect(result.contentType).toBe('image/webp')
  })

  it('rejects empty and over-cap raw bodies as too large before the processor', async () => {
    const { processor, infoSpy } = fakeProcessor({})
    await expectUpload(
      normalizeUserImage({ processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: new ArrayBuffer(0) }),
      'IMAGE_TOO_LARGE', 413,
    )
    const tooBig = new Uint8Array(2 * 1024 * 1024 + 1); tooBig.set(PNG_SIG, 0)
    await expectUpload(
      normalizeUserImage({ processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(tooBig) }),
      'IMAGE_TOO_LARGE', 413,
    )
    expect(infoSpy).not.toHaveBeenCalled()
  })
})

// --- decoder / dimension gates ----------------------------------------------

describe('normalizeUserImage decoder and dimension gates', () => {
  it('rejects an SVG or format-mismatched decoder result', async () => {
    const svg = fakeProcessor({ info: { format: 'image/svg+xml', fileSize: 0, width: 0, height: 0 } })
    await expectUpload(
      normalizeUserImage({ processor: svg.processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(png()) }),
      'INVALID_IMAGE', 400,
    )
    const mismatch = fakeProcessor({ info: { format: 'image/png', fileSize: 9, width: 10, height: 10 } })
    await expectUpload(
      normalizeUserImage({ processor: mismatch.processor, kind: 'STORE_LOGO', declaredContentType: 'image/jpeg', rawBytes: bufOf(jpeg()) }),
      'INVALID_IMAGE', 400,
    )
    expect(mismatch.transformSpy).not.toHaveBeenCalled()
  })

  it('rejects zero and non-integer dimensions', async () => {
    for (const dims of [{ width: 0, height: 10 }, { width: 10, height: 0 }, { width: 10.5, height: 10 }]) {
      const { processor } = fakeProcessor({ info: { format: 'image/png', fileSize: 9, ...dims } })
      await expectUpload(
        normalizeUserImage({ processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(png()) }),
        'INVALID_IMAGE', 400,
      )
    }
  })

  it('rejects an axis above 8192 or an area above 13 megapixels as too large', async () => {
    const axis = fakeProcessor({ info: { format: 'image/png', fileSize: 9, width: 8193, height: 10 } })
    await expectUpload(
      normalizeUserImage({ processor: axis.processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(png()) }),
      'IMAGE_TOO_LARGE', 413,
    )
    const area = fakeProcessor({ info: { format: 'image/png', fileSize: 9, width: 5000, height: 2601 } }) // 13,005,000
    await expectUpload(
      normalizeUserImage({ processor: area.processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(png()) }),
      'IMAGE_TOO_LARGE', 413,
    )
    expect(axis.transformSpy).not.toHaveBeenCalled()
  })

  it('accepts the exact axis and area boundaries', async () => {
    const { processor } = fakeProcessor({ info: { format: 'image/png', fileSize: 9, width: 8192, height: 1586 } }) // 12,992,512
    const result = await normalizeUserImage({
      processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(png()),
    })
    expect(result.sourceWidth).toBe(8192)
    expect(result.sourceHeight).toBe(1586)
  })
})

// --- processor exceptions ----------------------------------------------------

describe('normalizeUserImage processor exception classification', () => {
  it('maps a decoder not-an-image rejection (code 9412) to a 400 invalid image', async () => {
    const err = Object.assign(new Error('not an image'), { code: 9412 })
    const { processor } = fakeProcessor({ infoError: err })
    await expectUpload(
      normalizeUserImage({ processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(png()) }),
      'INVALID_IMAGE', 400,
    )
  })

  it('maps any other processor failure to a 503 processor-unavailable', async () => {
    const { processor } = fakeProcessor({ infoError: Object.assign(new Error('limit'), { code: 9422 }) })
    await expectUpload(
      normalizeUserImage({ processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(png()) }),
      'IMAGE_PROCESSOR_UNAVAILABLE', 503,
    )
    const t = fakeProcessor({ info: { format: 'image/png', fileSize: 9, width: 10, height: 10 }, transformError: new Error('down') })
    await expectUpload(
      normalizeUserImage({ processor: t.processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(png()) }),
      'IMAGE_PROCESSOR_UNAVAILABLE', 503,
    )
  })

  it('never leaks the provider message or code in the thrown error', async () => {
    const err = Object.assign(new Error('SECRET-PROVIDER-DETAIL'), { code: 9422 })
    const { processor } = fakeProcessor({ infoError: err })
    const caught = await normalizeUserImage({
      processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(png()),
    }).then(() => undefined, (e: unknown) => e as Error)
    expect(caught!.message).not.toContain('SECRET-PROVIDER-DETAIL')
    expect(caught!.message).not.toContain('9422')
  })
})

// --- transform contract ------------------------------------------------------

describe('normalizeUserImage transform contract', () => {
  it.each([
    ['STORE_LOGO', 1024, 1024, 100],
    ['PRODUCT_PHOTO', 1600, 1600, 85],
    ['INCIDENT_EVIDENCE', 2048, 2048, 100],
  ] as const)('requests the exact canonical transform for %s', async (kind, width, height, quality) => {
    const output = webpBytes(16) // saída canônica válida (RIFF...WEBP)
    const { processor, transformSpy } = fakeProcessor({
      info: { format: 'image/webp', fileSize: 20, width: 3000, height: 3000 }, output: [output],
    })
    const raw = bufOf(webpBytes())
    const result = await normalizeUserImage({ processor, kind, declaredContentType: 'image/webp', rawBytes: raw })
    expect(transformSpy).toHaveBeenCalledOnce()
    const [passedBytes, options] = transformSpy.mock.calls[0]!
    expect(passedBytes).toBe(raw)
    expect(options).toEqual({ width, height, fit: 'scale-down', format: 'image/webp', quality, anim: false })
    // Canonical output reaches the result; original source bytes are never returned.
    expect(new Uint8Array(result.bytes)).toEqual(output)
    expect(result.contentType).toBe('image/webp')
    expect(result.sizeBytes).toBe(16)
  })
})

describe('normalizeUserImage rejects non-WebP processor output', () => {
  const info = { format: 'image/png', fileSize: 9, width: 10, height: 10 }
  it.each([
    ['HTML', new TextEncoder().encode('<script>not-webp</script>')],
    ['PNG', png()],
    ['arbitrary bytes', new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 1, 2])],
  ] as const)('treats %s output as processor-unavailable (never stored as image/webp)', async (_label, out) => {
    const { processor } = fakeProcessor({ info, output: [out] })
    await expectUpload(
      normalizeUserImage({ processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(png()) }),
      'IMAGE_PROCESSOR_UNAVAILABLE', 503,
    )
  })
})

describe('createCloudflareImageProcessor output guard', () => {
  function imagesWith(contentType: string): ImagesBinding {
    return {
      info: async () => ({ format: 'image/png', fileSize: 1, width: 10, height: 10 }),
      input: () => ({
        transform: () => ({
          output: async () => ({
            image: () => streamFrom([webpBytes(16)]),
            contentType: () => contentType,
            response: () => new Response(),
          }),
        }),
      }),
    } as unknown as ImagesBinding
  }
  const opts = { width: 1024, height: 1024, fit: 'scale-down', format: 'image/webp', quality: 100, anim: false } as const

  it('rejects a transform whose provider content type is not image/webp', async () => {
    const processor = createCloudflareImageProcessor(imagesWith('text/html'))
    await expect(processor.transform(bufOf(webpBytes()), opts)).rejects.toBeInstanceOf(UploadError)
  })

  it('accepts a transform reporting image/webp', async () => {
    const processor = createCloudflareImageProcessor(imagesWith('image/webp'))
    await expect(processor.transform(bufOf(webpBytes()), opts)).resolves.toBeInstanceOf(ReadableStream)
  })
})

// --- bounded output reader ---------------------------------------------------

describe('normalizeUserImage bounded output', () => {
  const info = { format: 'image/png', fileSize: 9, width: 10, height: 10 }

  it('accepts output exactly at the policy ceiling assembled from fragments', async () => {
    const max = 2 * 1024 * 1024
    // Primeiro fragmento carrega a assinatura WebP; o conjunto montado é válido e == teto.
    const chunks = [webpBytes(max - 10), new Uint8Array(10)]
    const { processor } = fakeProcessor({ info, output: chunks })
    const result = await normalizeUserImage({
      processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(png()),
    })
    expect(result.sizeBytes).toBe(max)
  })

  it('rejects output one byte over the ceiling without producing partial output', async () => {
    const max = 2 * 1024 * 1024
    const chunks = [new Uint8Array(max).fill(7), new Uint8Array(1).fill(9)]
    const { processor } = fakeProcessor({ info, output: chunks })
    await expectUpload(
      normalizeUserImage({ processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(png()) }),
      'IMAGE_TOO_LARGE', 413,
    )
  })

  it('rejects an empty output stream', async () => {
    const { processor } = fakeProcessor({ info, output: [] })
    await expectUpload(
      normalizeUserImage({ processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(png()) }),
      'IMAGE_PROCESSOR_UNAVAILABLE', 503,
    )
  })

  it('rejects a stream that throws mid-read', async () => {
    const { processor } = fakeProcessor({ info, output: [new Uint8Array([1, 2, 3])], outputStreamThrowAfter: 1 })
    await expectUpload(
      normalizeUserImage({ processor, kind: 'STORE_LOGO', declaredContentType: 'image/png', rawBytes: bufOf(png()) }),
      'IMAGE_PROCESSOR_UNAVAILABLE', 503,
    )
  })
})

// --- polyglot / malicious regression ----------------------------------------

describe('normalizeUserImage stores decoder output, never the source', () => {
  it('drops an appended HTML/JS marker: only the canonical fixture is returned', async () => {
    const marker = new TextEncoder().encode('<script>UNIQUE-POLYGLOT-MARKER</script>')
    const source = new Uint8Array(JPEG_SIG.length + marker.length)
    source.set(JPEG_SIG, 0); source.set(marker, JPEG_SIG.length)
    const canonical = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
    const { processor } = fakeProcessor({
      info: { format: 'image/jpeg', fileSize: 12, width: 20, height: 20 }, output: [canonical],
    })
    const result = await normalizeUserImage({
      processor, kind: 'PRODUCT_PHOTO', declaredContentType: 'image/jpeg', rawBytes: bufOf(source),
    })
    const out = new Uint8Array(result.bytes)
    expect(out).toEqual(canonical)
    // The appended marker must be absent from the stored bytes.
    const haystack = new TextDecoder('latin1').decode(out)
    expect(haystack).not.toContain('UNIQUE-POLYGLOT-MARKER')
  })

  it.each([
    ['GIF', [0x47, 0x49, 0x46, 0x38]],
    ['PDF', [0x25, 0x50, 0x44, 0x46]],
    ['ZIP', [0x50, 0x4b, 0x03, 0x04]],
    ['HTML', [0x3c, 0x21, 0x44, 0x4f]],
  ] as const)('rejects a %s payload declared as an image without touching the processor', async (_label, sig) => {
    const { processor, infoSpy } = fakeProcessor({})
    await expectUpload(
      normalizeUserImage({ processor, kind: 'PRODUCT_PHOTO', declaredContentType: 'image/png', rawBytes: bufOf(withSignature([...sig])) }),
      'INVALID_IMAGE', 400,
    )
    expect(infoSpy).not.toHaveBeenCalled()
  })
})
