import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const ON_PATH = ["google-chrome", "chromium", "chromium-browser", "chrome-headless-shell"]
const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

function answersVersion(binary: string): boolean {
  try {
    execFileSync(binary, ["--version"], { stdio: "ignore", timeout: 10_000, killSignal: "SIGKILL" })
    return true
  } catch {
    return false
  }
}

/**
 * A Chrome, Chromium or chrome-headless-shell binary: the `CHROME` variable, then the PATH, then
 * the macOS application, then Playwright's browser cache.
 */
export function findChrome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CHROME) {
    if (!answersVersion(env.CHROME)) throw new Error(`CHROME is not a browser: ${env.CHROME}`)
    return env.CHROME
  }
  const onPath = ON_PATH.find(answersVersion)
  if (onPath) return onPath
  if (existsSync(MAC_CHROME)) return MAC_CHROME
  const cache = join(homedir(), ".cache", "ms-playwright")
  for (const entry of existsSync(cache) ? readdirSync(cache).toSorted().toReversed() : [])
    for (const path of [
      join(cache, entry, "chrome-headless-shell-linux64", "chrome-headless-shell"),
      join(cache, entry, "chrome-linux", "headless_shell"),
      join(cache, entry, "chrome-linux64", "chrome"),
    ])
      if (existsSync(path)) return path
  throw new Error("No Chrome found. Set CHROME to a Chrome or Chromium binary.")
}

export interface RenderHtmlOptions {
  html: string
  width: number
  height: number
  /** Found with `findChrome` by default. */
  chrome?: string
  /** Where the temporary page is written; the system's temporary folder by default. */
  workDirectory?: string
}

/**
 * Draws a page at `width` × `height`, one device pixel per CSS pixel, in sRGB. What the page leaves
 * unpainted stays transparent. The page may load local files through `file:` URLs, and is captured
 * once its load event has fired.
 */
export function renderHtmlToPng({
  html,
  width,
  height,
  chrome = findChrome(),
  workDirectory = tmpdir(),
}: RenderHtmlOptions): Buffer {
  mkdirSync(workDirectory, { recursive: true })
  const work = mkdtempSync(join(workDirectory, "render-html-"))
  try {
    const page = join(work, "page.html")
    const shot = join(work, "shot.png")
    writeFileSync(page, html)
    execFileSync(
      chrome,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--hide-scrollbars",
        "--allow-file-access-from-files",
        "--force-device-scale-factor=1",
        "--force-color-profile=srgb",
        "--default-background-color=00000000",
        `--user-data-dir=${join(work, "profile")}`,
        `--window-size=${width},${height}`,
        `--screenshot=${shot}`,
        pathToFileURL(page).href,
      ],
      { stdio: ["ignore", "ignore", "pipe"], timeout: 60_000, killSignal: "SIGKILL" },
    )
    return readFileSync(shot)
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
