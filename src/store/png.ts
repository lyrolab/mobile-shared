// A small PNG reader and writer on node:zlib, so an app needs no image package. It reads 8-bit grey,
// grey + alpha, RGB and RGBA without interlacing: app icons, Chrome screenshots, simulator and
// emulator captures.
import { deflateSync, inflateSync } from "node:zlib"

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const CHANNELS_OF_COLOR_TYPE: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 }

export interface PngImage {
  width: number
  height: number
  /** Four bytes per pixel, row by row. */
  rgba: Uint8Array
}

export type RgbColor = readonly [number, number, number]

export interface PngHeader {
  width: number
  height: number
  bitDepth: number
  /** 2 is RGB, 6 is RGB with an alpha channel. */
  colorType: number
  interlace: number
  /** One colour of an image without an alpha channel is transparent (a `tRNS` chunk). */
  transparentColor: boolean
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

function predict(filter: number, a: number, b: number, c: number): number {
  switch (filter) {
    case 0:
      return 0
    case 1:
      return a
    case 2:
      return b
    case 3:
      return (a + b) >> 1
    case 4:
      return paeth(a, b, c)
    default:
      throw new Error(`bad PNG filter ${filter}`)
  }
}

function* chunksOf(buffer: Buffer): Generator<{ type: string; data: Buffer }> {
  for (let offset = 8; offset + 12 <= buffer.length;) {
    const end = offset + 8 + buffer.readUInt32BE(offset)
    if (end + 4 > buffer.length) break
    if (crc32(buffer.subarray(offset + 4, end)) !== buffer.readUInt32BE(end))
      throw new Error("the PNG is damaged")
    const type = buffer.toString("ascii", offset + 4, offset + 8)
    yield { type, data: buffer.subarray(offset + 8, end) }
    if (type === "IEND") return
    offset = end + 4
  }
  throw new Error("the PNG is incomplete")
}

/** Size, colour type, bit depth and transparency of a whole PNG, without decoding its pixels. */
export function readPngHeader(buffer: Buffer): PngHeader {
  if (!buffer.subarray(0, 8).equals(SIGNATURE)) throw new Error("not a PNG")
  let transparentColor = false
  for (const { type } of chunksOf(buffer)) {
    if (type === "tRNS") transparentColor = true
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
    bitDepth: buffer[24]!,
    colorType: buffer[25]!,
    interlace: buffer[28]!,
    transparentColor,
  }
}

export function decodePng(buffer: Buffer): PngImage {
  const { width, height, bitDepth, colorType, interlace, transparentColor } = readPngHeader(buffer)
  const channels = CHANNELS_OF_COLOR_TYPE[colorType]
  if (bitDepth !== 8 || channels === undefined || interlace !== 0 || transparentColor)
    throw new Error(
      `unsupported PNG (bit depth ${bitDepth}, colour type ${colorType}, interlace ${interlace}${transparentColor ? ", transparent colour" : ""})`,
    )

  const compressed = [...chunksOf(buffer)]
    .filter(({ type }) => type === "IDAT")
    .map(({ data }) => data)
  const expected = (width * channels + 1) * height
  const raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: expected })
  if (raw.length !== expected) throw new Error("the PNG is incomplete")
  const stride = width * channels
  const pixels = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const row = y * stride
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? pixels[row + x - channels]! : 0
      const b = y > 0 ? pixels[row - stride + x]! : 0
      const c = x >= channels && y > 0 ? pixels[row - stride + x - channels]! : 0
      pixels[row + x] = (line[x]! + predict(filter, a, b, c)) & 0xff
    }
  }

  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    const p = i * channels
    const grey = channels <= 2
    rgba[i * 4] = pixels[p]!
    rgba[i * 4 + 1] = grey ? pixels[p]! : pixels[p + 1]!
    rgba[i * 4 + 2] = grey ? pixels[p]! : pixels[p + 2]!
    rgba[i * 4 + 3] = channels === 2 ? pixels[p + 1]! : channels === 4 ? pixels[p + 3]! : 255
  }
  return { width, height, rgba }
}

function encode(image: PngImage, channels: 3 | 4, background: RgbColor): Buffer {
  const { width, height, rgba } = image
  const stride = width * channels
  const pixels = new Uint8Array(stride * height)
  for (let i = 0; i < width * height; i++) {
    if (channels === 4) {
      pixels.set(rgba.subarray(i * 4, i * 4 + 4), i * 4)
      continue
    }
    const alpha = rgba[i * 4 + 3]! / 255
    for (let c = 0; c < 3; c++)
      pixels[i * 3 + c] = Math.round(rgba[i * 4 + c]! * alpha + background[c]! * (1 - alpha))
  }

  // Per row, the filter with the smallest sum of absolute residuals.
  const raw = Buffer.alloc((stride + 1) * height)
  let candidate = new Uint8Array(stride)
  let bestBytes = new Uint8Array(stride)
  for (let y = 0; y < height; y++) {
    const row = y * stride
    let bestFilter = 0
    let bestScore = Infinity
    for (let filter = 0; filter <= 4; filter++) {
      let score = 0
      for (let x = 0; x < stride && score < bestScore; x++) {
        const a = x >= channels ? pixels[row + x - channels]! : 0
        const b = y > 0 ? pixels[row - stride + x]! : 0
        const c = x >= channels && y > 0 ? pixels[row - stride + x - channels]! : 0
        const residual = (pixels[row + x]! - predict(filter, a, b, c)) & 0xff
        candidate[x] = residual
        score += residual < 128 ? residual : 256 - residual
      }
      if (score < bestScore) {
        bestFilter = filter
        bestScore = score
        ;[candidate, bestBytes] = [bestBytes, candidate]
      }
    }
    raw[y * (stride + 1)] = bestFilter
    raw.set(bestBytes, y * (stride + 1) + 1)
  }

  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = channels === 3 ? 2 : 6
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

/** An 8-bit RGB PNG without an alpha channel; transparency is flattened over `background`. */
export function encodeOpaquePng(image: PngImage, background: RgbColor = [255, 255, 255]): Buffer {
  return encode(image, 3, background)
}

/** An 8-bit RGBA ("32-bit") PNG. */
export function encodeRgbaPng(image: PngImage): Buffer {
  return encode(image, 4, [0, 0, 0])
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, "ascii"), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

/** One axis of an area-average resample (exact for downscales, linear-ish up). */
function resampleAxis(
  source: Uint8Array,
  output: Uint8Array,
  length: number,
  targetLength: number,
  count: number,
  read: (line: number, position: number) => number,
  write: (line: number, position: number) => number,
): void {
  const scale = length / targetLength
  for (let line = 0; line < count; line++)
    for (let t = 0; t < targetLength; t++) {
      const start = t * scale
      const end = start + scale
      const sums: [number, number, number, number] = [0, 0, 0, 0]
      let weight = 0
      for (let s = Math.floor(start); s < Math.min(Math.ceil(end), length); s++) {
        const w = Math.min(end, s + 1) - Math.max(start, s)
        if (w <= 0) continue
        const pixel = read(line, s)
        // Premultiply so transparent pixels don't bleed their colour.
        const alpha = source[pixel + 3]!
        for (let c = 0; c < 3; c++) sums[c]! += source[pixel + c]! * alpha * w
        sums[3] += alpha * w
        weight += w
      }
      const target = write(line, t)
      const alpha = sums[3] / weight
      output[target + 3] = Math.round(alpha)
      for (let c = 0; c < 3; c++)
        output[target + c] = alpha === 0 ? 0 : Math.round(sums[c]! / sums[3])
    }
}

/** The image scaled to exactly `width` × `height`. */
export function resizeImage(image: PngImage, width: number, height: number): PngImage {
  if (image.width === width && image.height === height) return image
  const horizontal = new Uint8Array(width * image.height * 4)
  resampleAxis(
    image.rgba,
    horizontal,
    image.width,
    width,
    image.height,
    (y, x) => (y * image.width + x) * 4,
    (y, x) => (y * width + x) * 4,
  )
  const vertical = new Uint8Array(width * height * 4)
  resampleAxis(
    horizontal,
    vertical,
    image.height,
    height,
    width,
    (x, y) => (y * width + x) * 4,
    (x, y) => (y * width + x) * 4,
  )
  return { width, height, rgba: vertical }
}

/** The colour of the top-left pixel: the background of a screen capture. */
export function cornerColor(image: PngImage): RgbColor {
  return [image.rgba[0]!, image.rgba[1]!, image.rgba[2]!]
}

/** Centres `image` on a `width` × `height` canvas of `color`. */
export function padImage(
  image: PngImage,
  width: number,
  height: number,
  color: RgbColor = cornerColor(image),
): PngImage {
  if (image.width > width || image.height > height)
    throw new Error(`cannot pad ${image.width}x${image.height} to the smaller ${width}x${height}`)
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) rgba.set([...color, 255], i * 4)
  const left = Math.floor((width - image.width) / 2)
  const top = Math.floor((height - image.height) / 2)
  for (let y = 0; y < image.height; y++)
    rgba.set(
      image.rgba.subarray(y * image.width * 4, (y + 1) * image.width * 4),
      ((top + y) * width + left) * 4,
    )
  return { width, height, rgba }
}

/** Scales `image` to fit inside `width` × `height`, then pads it to exactly that. */
export function fitImage(
  image: PngImage,
  width: number,
  height: number,
  color: RgbColor = cornerColor(image),
): PngImage {
  const scale = Math.min(width / image.width, height / image.height)
  const scaled = resizeImage(
    image,
    Math.min(width, Math.round(image.width * scale)),
    Math.min(height, Math.round(image.height * scale)),
  )
  return padImage(scaled, width, height, color)
}
