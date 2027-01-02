import { describe, expect, it } from "vitest"
import {
  checkPlayFeatureGraphic,
  checkPlayIcon,
  checkStoreImage,
  checkStoreSet,
  encodeOpaquePng,
  encodeRgbaPng,
  isStoreDisplay,
  type PngImage,
} from "../../src/store/index.js"
import { sealed } from "./sealed.js"

const blank = (width: number, height: number): PngImage => ({
  width,
  height,
  rgba: new Uint8Array(width * height * 4),
})

/** A file that says it is `width` × `height`: the checks do not decode the pixels. */
function png(width: number, height: number, colorType = 2, extraBytes = 0): Buffer {
  const file = encodeOpaquePng(blank(1, 1))
  file.writeUInt32BE(width, 16)
  file.writeUInt32BE(height, 20)
  file[25] = colorType
  return Buffer.concat([sealed(file), Buffer.alloc(extraBytes)])
}

const named = (...files: Buffer[]) => files.map((file, i) => ({ name: `${i + 1}.png`, png: file }))

describe("checkStoreImage", () => {
  it.each([
    ["iphone-6.9", 1320, 2868],
    ["iphone-6.9", 2868, 1320],
    ["iphone-6.3", 1206, 2622],
    ["ipad-13", 2064, 2752],
    ["iphone-duo-outer", 1398, 2034],
    ["iphone-duo-inner", 2007, 2853],
    ["play-phone", 1080, 1920],
    ["play-tablet-10", 2560, 1440],
    ["play-foldable", 1600, 2560],
    ["play-foldable", 1080, 1920],
  ] as const)("accepts %s at %ix%i", (display, width, height) => {
    expect(checkStoreImage(display, png(width, height))).toEqual([])
  })

  it.each([
    ["iphone-6.9", 1206, 2622, "expected 1320x2868"],
    ["iphone-6.9", 1320, 2796, "expected 1320x2868"],
    ["play-phone", 720, 1280, "sides must be 1080 to 3840 px"],
    ["play-phone", 1320, 2868, "accepted shapes"],
    ["play-foldable", 1320, 2868, "accepted shapes"],
  ] as const)("refuses %s at %ix%i", (display, width, height, problem) => {
    expect(checkStoreImage(display, png(width, height)).join()).toContain(problem)
  })

  it("refuses transparency, and a file too large for Google Play", () => {
    expect(checkStoreImage("iphone-6.9", png(1320, 2868, 6))).toEqual([
      "must be 24-bit RGB without transparency",
    ])
    expect(checkStoreImage("play-phone", png(1080, 1920, 2, 9 * 1024 * 1024))).toEqual([
      "is over 8 MB",
    ])
  })
})

describe("checkStoreSet", () => {
  it("counts the images", () => {
    expect(checkStoreSet("iphone-6.9", [])).toEqual(["has 0 images, expected 1 to 10"])
    expect(checkStoreSet("play-phone", named(png(1080, 1920)))).toEqual([
      "has 1 images, expected 4 to 8",
    ])
  })

  it("names the image at fault", () => {
    expect(checkStoreSet("iphone-6.3", named(png(1206, 2622), png(1, 1)))[0]).toMatch(
      /^2\.png is 1x1/,
    )
  })

  it("asks a foldable set for its three shapes", () => {
    const square = png(2160, 2160)
    const landscape = png(2560, 1920)
    const portrait = png(1600, 2560)
    expect(checkStoreSet("play-foldable", named(square, landscape, portrait))).toEqual([])
    expect(checkStoreSet("play-foldable", named(square, square, portrait))).toEqual([
      "has no image with a width to height ratio of 1.33",
    ])
  })
})

describe("Google Play graphics", () => {
  it("wants a 32-bit icon and an opaque feature graphic", () => {
    expect(checkPlayIcon(encodeRgbaPng(blank(512, 512)))).toEqual([])
    expect(checkPlayIcon(png(512, 512))).toEqual(["must be a 32-bit PNG"])
    expect(checkPlayIcon(png(1024, 1024, 6, 2 * 1024 * 1024))).toHaveLength(2)
    expect(checkPlayFeatureGraphic(png(1024, 500))).toEqual([])
    expect(checkPlayFeatureGraphic(png(1024, 512, 6))).toHaveLength(2)
  })
})

it("recognises the name of a display", () => {
  expect(isStoreDisplay("ipad-13")).toBe(true)
  expect(isStoreDisplay("toString")).toBe(false)
})
