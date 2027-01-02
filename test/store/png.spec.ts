import { deflateSync } from "node:zlib"
import { crc32 } from "node:zlib"
import { describe, expect, it } from "vitest"
import {
  decodePng,
  encodeOpaquePng,
  encodeRgbaPng,
  fitImage,
  padImage,
  readPngHeader,
  resizeImage,
  type PngImage,
} from "../../src/store/index.js"

/** Writes the checksum of every chunk again, after a test changed one. */
function sealed(file: Buffer): Buffer {
  for (let offset = 8; offset < file.length;) {
    const end = offset + 8 + file.readUInt32BE(offset)
    file.writeUInt32BE(crc32(file.subarray(offset + 4, end)), end)
    offset = end + 4
  }
  return file
}

function gradient(width: number, height: number): PngImage {
  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      rgba.set([(x * 7) % 256, (y * 11) % 256, (x * y) % 256, (x + y) % 256], (y * width + x) * 4)
  return { width, height, rgba }
}

const flat = (width: number, height: number, pixel: number[]): PngImage => ({
  width,
  height,
  rgba: new Uint8Array(Array.from({ length: width * height }, () => pixel).flat()),
})

const pixelAt = ({ rgba, width }: PngImage, x: number, y: number) => [
  ...rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 4),
]

describe("PNG files", () => {
  it("keeps every pixel and the transparency of a 32-bit image", () => {
    const image = gradient(37, 23)
    const png = encodeRgbaPng(image)
    expect(readPngHeader(png)).toMatchObject({ width: 37, height: 23, bitDepth: 8, colorType: 6 })
    expect(decodePng(png)).toEqual(image)
  })

  it("writes an opaque image without an alpha channel", () => {
    const png = encodeOpaquePng(flat(3, 2, [200, 100, 0, 128]), [0, 0, 0])
    expect(readPngHeader(png)).toMatchObject({ width: 3, height: 2, colorType: 2 })
    expect(pixelAt(decodePng(png), 2, 1)).toEqual([100, 50, 0, 255])
  })

  it("rejects what it cannot read", () => {
    expect(() => readPngHeader(Buffer.from("GIF89a, not a PNG at all"))).toThrow("not a PNG")
    const sixteenBit = encodeRgbaPng(flat(1, 1, [0, 0, 0, 0]))
    sixteenBit[24] = 16
    expect(() => decodePng(sealed(sixteenBit))).toThrow("bit depth 16")
  })

  it("rejects an image cut short", () => {
    const { rgba } = gradient(4, 4)
    const short = encodeRgbaPng({ width: 4, height: 3, rgba: rgba.slice(0, 48) })
    short.writeUInt32BE(4, 20)
    expect(() => decodePng(short)).toThrow("damaged")
    expect(() => decodePng(sealed(short))).toThrow("incomplete")
    const whole = encodeRgbaPng(flat(1, 1, [1, 2, 3, 255]))
    expect(() => readPngHeader(whole.subarray(0, 33))).toThrow("incomplete")
    expect(() => readPngHeader(whole.subarray(0, -12))).toThrow("incomplete")
  })

  it("does not take an image with a transparent colour for an opaque one", () => {
    const opaque = encodeOpaquePng(flat(1, 1, [1, 2, 3, 255]))
    const idat = opaque.indexOf("IDAT") - 4
    const chunk = Buffer.concat([Buffer.from([0, 0, 0, 6]), Buffer.from("tRNS"), Buffer.alloc(10)])
    const keyed = sealed(Buffer.concat([opaque.subarray(0, idat), chunk, opaque.subarray(idat)]))
    expect(readPngHeader(opaque).transparentColor).toBe(false)
    expect(readPngHeader(keyed).transparentColor).toBe(true)
    expect(() => decodePng(keyed)).toThrow("transparent colour")
  })

  it("reads an image without colour", () => {
    const grey = encodeRgbaPng(flat(2, 1, [0, 0, 0, 0]))
    grey[25] = 0
    const idat = grey.indexOf("IDAT")
    const data = deflateSync(Buffer.from([0, 10, 250]))
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const file = Buffer.concat([
      grey.subarray(0, idat - 4),
      length,
      Buffer.from("IDAT"),
      data,
      Buffer.alloc(4),
      Buffer.from([0, 0, 0, 0]),
      Buffer.from("IEND"),
      Buffer.alloc(4),
    ])
    expect(decodePng(sealed(file)).rgba).toEqual(
      new Uint8Array([10, 10, 10, 255, 250, 250, 250, 255]),
    )
  })
})

describe("image sizes", () => {
  it("averages the pixels it merges", () => {
    const halves = { width: 2, height: 1, rgba: new Uint8Array([0, 0, 0, 255, 200, 100, 50, 255]) }
    expect(pixelAt(resizeImage(halves, 1, 1), 0, 0)).toEqual([100, 50, 25, 255])
  })

  it("does not let transparent pixels tint their neighbours", () => {
    const halves = { width: 2, height: 1, rgba: new Uint8Array([255, 0, 0, 0, 0, 0, 200, 255]) }
    expect(pixelAt(resizeImage(halves, 1, 1), 0, 0)).toEqual([0, 0, 200, 128])
  })

  it("fits an image whole, in the middle of its canvas", () => {
    const red = [200, 0, 0, 255]
    const blue = [0, 0, 200, 255]
    const halves = {
      width: 1,
      height: 2,
      rgba: new Uint8Array([...red, ...blue]),
    }
    const fitted = fitImage(halves, 40, 40, [255, 255, 255])
    expect([fitted.width, fitted.height]).toEqual([40, 40])
    expect(pixelAt(fitted, 9, 20)).toEqual([255, 255, 255, 255])
    expect(pixelAt(fitted, 10, 0)).toEqual(red)
    expect(pixelAt(fitted, 29, 19)).toEqual(red)
    expect(pixelAt(fitted, 10, 20)).toEqual(blue)
    expect(pixelAt(fitted, 29, 39)).toEqual(blue)
    expect(pixelAt(fitted, 30, 20)).toEqual([255, 255, 255, 255])
  })

  it("pads with the image's own background by default", () => {
    expect(pixelAt(padImage(flat(2, 2, [1, 2, 3, 255]), 4, 4), 0, 0)).toEqual([1, 2, 3, 255])
    const padded = padImage(flat(2, 2, [9, 9, 9, 255]), 4, 4, [0, 0, 0])
    expect(pixelAt(padded, 0, 0)).toEqual([0, 0, 0, 255])
    expect(pixelAt(padded, 1, 1)).toEqual([9, 9, 9, 255])
  })

  it("refuses to crop while padding", () => {
    expect(() => padImage(flat(5, 5, [0, 0, 0, 255]), 4, 4)).toThrow("cannot pad")
  })
})
