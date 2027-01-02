import { readPngHeader, type PngHeader } from "./png.js"

export type StoreDisplay =
  | "iphone-6.9"
  | "iphone-6.3"
  | "ipad-13"
  | "iphone-duo-outer"
  | "iphone-duo-inner"
  | "play-phone"
  | "play-tablet-7"
  | "play-tablet-10"
  | "play-foldable"

type Size = readonly [width: number, height: number]

export interface StoreDisplayRule {
  store: "app-store" | "google-play"
  /** What the store accepts, in portrait. Landscape swaps the sides. */
  sizes?: readonly Size[]
  /** What the store accepts when it gives limits instead of sizes. */
  limits?: {
    minSide: number
    maxSide: number
    /** Long side divided by short side. */
    ratios: readonly number[]
  }
  /** Ratios (width divided by height) of which the set needs at least one image each. */
  requiredRatios?: readonly number[]
  minImages: number
  maxImages: number
}

const NINE_SIXTEEN = 16 / 9
const PLAY_MAX_BYTES = 8 * 1024 * 1024

/**
 * The screenshot sets of both stores.
 *
 * - https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/
 * - https://support.google.com/googleplay/android-developer/answer/9866151
 *
 * Google Play phone and tablet rows hold the sizes that qualify an app for featuring, which are
 * stricter than the sizes the console accepts.
 */
export const storeDisplays: Readonly<Record<StoreDisplay, StoreDisplayRule>> = {
  "iphone-6.9": {
    store: "app-store",
    sizes: [
      [1320, 2868],
      [1290, 2796],
      [1260, 2736],
    ],
    minImages: 1,
    maxImages: 10,
  },
  "iphone-6.3": {
    store: "app-store",
    sizes: [
      [1206, 2622],
      [1179, 2556],
    ],
    minImages: 1,
    maxImages: 10,
  },
  "ipad-13": {
    store: "app-store",
    sizes: [
      [2064, 2752],
      [2048, 2732],
    ],
    minImages: 1,
    maxImages: 10,
  },
  "iphone-duo-outer": {
    store: "app-store",
    sizes: [[1398, 2034]],
    minImages: 1,
    maxImages: 10,
  },
  "iphone-duo-inner": {
    store: "app-store",
    sizes: [[2007, 2853]],
    minImages: 1,
    maxImages: 10,
  },
  "play-phone": {
    store: "google-play",
    limits: { minSide: 1080, maxSide: 3840, ratios: [NINE_SIXTEEN] },
    minImages: 4,
    maxImages: 8,
  },
  "play-tablet-7": {
    store: "google-play",
    limits: { minSide: 1080, maxSide: 7680, ratios: [NINE_SIXTEEN] },
    minImages: 4,
    maxImages: 8,
  },
  "play-tablet-10": {
    store: "google-play",
    limits: { minSide: 1080, maxSide: 7680, ratios: [NINE_SIXTEEN] },
    minImages: 4,
    maxImages: 8,
  },
  "play-foldable": {
    store: "google-play",
    limits: { minSide: 960, maxSide: 3840, ratios: [1, 4 / 3, 16 / 10, NINE_SIXTEEN] },
    requiredRatios: [1, 4 / 3, 10 / 16],
    minImages: 3,
    maxImages: 8,
  },
}

export function isStoreDisplay(value: string): value is StoreDisplay {
  return Object.hasOwn(storeDisplays, value)
}

const isOpaque = ({ bitDepth, colorType, transparentColor }: PngHeader) =>
  bitDepth === 8 && colorType === 2 && !transparentColor

const sameRatio = (a: number, b: number) => Math.abs(a - b) < 0.005

/** What the store would refuse in one image; empty when it is fine. */
export function checkStoreImage(display: StoreDisplay, png: Buffer): string[] {
  const { sizes, limits, store } = storeDisplays[display]
  const header = readPngHeader(png)
  const { width, height } = header
  const size = `${width}x${height}`
  const problems: string[] = []
  if (!isOpaque(header)) problems.push("must be 24-bit RGB without transparency")
  if (store === "google-play" && png.length > PLAY_MAX_BYTES) problems.push("is over 8 MB")
  const short = Math.min(width, height)
  const long = Math.max(width, height)
  if (sizes && !sizes.some(([w, h]) => w === short && h === long))
    problems.push(`is ${size}, expected ${sizes.map(([w, h]) => `${w}x${h}`).join(" or ")}`)
  if (limits) {
    if (short < limits.minSide || long > limits.maxSide)
      problems.push(`is ${size}, sides must be ${limits.minSide} to ${limits.maxSide} px`)
    if (!limits.ratios.some((ratio) => sameRatio(ratio, long / short)))
      problems.push(`is ${size}, which is not one of the accepted shapes`)
  }
  return problems
}

/** What the store would refuse in the set of one display and one language. */
export function checkStoreSet(
  display: StoreDisplay,
  images: ReadonlyArray<{ name: string; png: Buffer }>,
): string[] {
  const { minImages, maxImages, requiredRatios = [] } = storeDisplays[display]
  const problems = images.flatMap(({ name, png }) =>
    checkStoreImage(display, png).map((problem) => `${name} ${problem}`),
  )
  if (images.length < minImages || images.length > maxImages)
    problems.push(`has ${images.length} images, expected ${minImages} to ${maxImages}`)
  const ratios = images.map(({ png }) => {
    const { width, height } = readPngHeader(png)
    return width / height
  })
  for (const required of requiredRatios)
    if (!ratios.some((ratio) => sameRatio(ratio, required)))
      problems.push(`has no image with a width to height ratio of ${required.toFixed(2)}`)
  return problems
}

/** What Google Play would refuse in the 512 px icon. */
export function checkPlayIcon(png: Buffer): string[] {
  const { width, height, bitDepth, colorType } = readPngHeader(png)
  const problems: string[] = []
  if (width !== 512 || height !== 512) problems.push(`is ${width}x${height}, expected 512x512`)
  if (bitDepth !== 8 || colorType !== 6) problems.push("must be a 32-bit PNG")
  if (png.length > 1024 * 1024) problems.push("is over 1024 KB")
  return problems
}

/** What Google Play would refuse in the feature graphic. */
export function checkPlayFeatureGraphic(png: Buffer): string[] {
  const header = readPngHeader(png)
  const { width, height } = header
  const problems: string[] = []
  if (width !== 1024 || height !== 500) problems.push(`is ${width}x${height}, expected 1024x500`)
  if (!isOpaque(header)) problems.push("must be 24-bit RGB without transparency")
  return problems
}
