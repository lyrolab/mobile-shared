import { deflateSync } from "node:zlib"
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
    expect(() => decodePng(sixteenBit)).toThrow("bit depth 16")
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
    expect(decodePng(file).rgba).toEqual(new Uint8Array([10, 10, 10, 255, 250, 250, 250, 255]))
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

  it("centres an image on a canvas of its own background", () => {
    const fitted = fitImage(flat(10, 20, [1, 2, 3, 255]), 40, 40)
    expect([fitted.width, fitted.height]).toEqual([40, 40])
    expect(pixelAt(fitted, 0, 0)).toEqual([1, 2, 3, 255])
    const padded = padImage(flat(2, 2, [9, 9, 9, 255]), 4, 4, [0, 0, 0])
    expect(pixelAt(padded, 0, 0)).toEqual([0, 0, 0, 255])
    expect(pixelAt(padded, 1, 1)).toEqual([9, 9, 9, 255])
  })

  it("refuses to crop while padding", () => {
    expect(() => padImage(flat(5, 5, [0, 0, 0, 255]), 4, 4)).toThrow("cannot pad")
  })
})
