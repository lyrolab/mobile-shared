import { describe, expect, it } from "vitest"
import { decodePng, findChrome, renderHtmlToPng } from "../../src/store/index.js"

function browser(): string | undefined {
  try {
    return findChrome()
  } catch {
    return undefined
  }
}

describe("findChrome", () => {
  it("fails on a CHROME variable that is not a browser", () => {
    expect(() => findChrome({ CHROME: "/no/such/browser" })).toThrow("CHROME is not a browser")
  })
})

describe.skipIf(browser() === undefined)("renderHtmlToPng", () => {
  it("draws the page at its exact size and keeps what is unpainted transparent", () => {
    const html = `<body style="margin:0"><div style="width:50px;height:40px;background:#c84b31"></div>`
    const image = decodePng(renderHtmlToPng({ html, width: 640, height: 900 }))
    expect([image.width, image.height]).toEqual([640, 900])
    expect([...image.rgba.subarray(0, 4)]).toEqual([200, 75, 49, 255])
    expect(image.rgba.at(-1)).toBe(0)
  }, 30_000)
})
