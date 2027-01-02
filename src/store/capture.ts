import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { CommandRunner } from "../cli/runner.js"
import { decodePng } from "./png.js"
import { CaptureCancelledError } from "./session.js"

export type Appearance = "light" | "dark"

export interface CaptureScene {
  /** What the app is told to open. */
  name: string
  /** The appearance of the system while this scene is captured; light by default. */
  appearance?: Appearance
}

export interface CaptureLocale {
  /** The folder of the captures, and the `locale` the app reports. */
  name: string
  /** A BCP 47 tag with its region, such as `fr-FR`. */
  tag: string
}

/** What the app reports about the scene it opens, as one JSON object. */
export interface CaptureReport {
  status: "opening" | "ready" | "failed"
  scene: string
  locale: string
  problems: string[]
  /** Whatever else the app says about the screen, such as where a part of it is. */
  [detail: string]: unknown
}

export interface CaptureDependencies {
  runner: CommandRunner
  log?: (message: string) => void
  sleep?: (milliseconds: number) => Promise<void>
  now?: () => number
}

export interface CaptureTimings {
  /** How long a scene may take to be ready. */
  readyTimeoutMs: number
  /** How long a ready screen may take to stop moving. */
  settleTimeoutMs: number
  /** How long the screen must show the same image to count as at rest. */
  restMs: number
  /** Time between two looks at the app or the screen. */
  intervalMs: number
}

export const defaultCaptureTimings: CaptureTimings = {
  readyTimeoutMs: 60_000,
  settleTimeoutMs: 15_000,
  restMs: 1_000,
  intervalMs: 500,
}

/** A simulator or an emulator that is running, with the app installed. */
export interface CaptureDevice {
  open(scene: CaptureScene, locale: CaptureLocale): Promise<void>
  /** The last report of the app since `open`. */
  readReport(): Promise<CaptureReport | undefined>
  /** Whether the app still runs, and is what the screen shows: a report outlives its app. */
  isShowingApp(): Promise<boolean>
  /** Throws once the capture is cancelled. */
  throwIfCancelled?(): void
  /** Writes a PNG of the screen at `path`. */
  screenshot(path: string): Promise<void>
}

export interface CaptureFailure {
  scene: string
  locale: string
  reason: string
}

const sleepFor = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds))

export function parseCaptureReport(text: string | undefined): CaptureReport | undefined {
  if (!text) return undefined
  try {
    const value = JSON.parse(text) as Partial<CaptureReport> | null
    if (typeof value?.status !== "string" || typeof value.scene !== "string") return undefined
    return {
      ...value,
      status: value.status,
      scene: value.scene,
      locale: value.locale ?? "",
      problems: value.problems ?? [],
    }
  } catch {
    // Read while the app was writing it: the next look has the whole report.
    return undefined
  }
}

/** An app that says nothing does not start: the other scenes would only wait in vain. */
class SilentAppError extends Error {
  override readonly name = "SilentAppError"
}

function throwOnProblems({ status, problems }: CaptureReport): void {
  if (status === "failed" || problems.length > 0)
    throw new Error(problems.join("; ") || "the app could not open the scene")
}

async function waitUntilReady(
  device: CaptureDevice,
  scene: CaptureScene,
  locale: CaptureLocale,
  timings: CaptureTimings,
  { sleep = sleepFor, now = Date.now }: CaptureDependencies,
): Promise<void> {
  const deadline = now() + timings.readyTimeoutMs
  let last: CaptureReport | undefined
  while (now() < deadline) {
    last = (await device.readReport()) ?? last
    if (last?.scene === scene.name) {
      throwOnProblems(last)
      if (last.status === "ready") {
        if (last.locale !== locale.name)
          throw new Error(`the app is in "${last.locale}", expected "${locale.name}"`)
        return
      }
    }
    await sleep(timings.intervalMs)
  }
  const waited = `not ready after ${timings.readyTimeoutMs / 1000} s`
  if (!last) throw new SilentAppError(`${waited}, the app reported nothing`)
  throw new Error(`${waited}, last report: ${JSON.stringify(last)}`)
}

/** Takes screenshots until they have been the same image for `restMs`, and returns it. */
async function screenshotAtRest(
  device: CaptureDevice,
  directory: string,
  timings: CaptureTimings,
  { sleep = sleepFor, now = Date.now }: CaptureDependencies,
): Promise<Buffer> {
  const deadline = now() + timings.settleTimeoutMs
  let previous: Buffer | undefined
  let since = now()
  for (let shot = 0; shot === 0 || now() < deadline; shot++) {
    const path = join(directory, `${shot}.png`)
    await device.screenshot(path)
    const current = await readFile(path)
    await rm(path, { force: true })
    if (!previous?.equals(current)) {
      previous = current
      since = now()
    } else if (now() - since >= timings.restMs) {
      decodePng(current)
      return current
    }
    await sleep(timings.intervalMs)
  }
  throw new Error(`the screen still moves after ${timings.settleTimeoutMs / 1000} s`)
}

/**
 * Captures every scene in every locale into `<outputDirectory>/<locale>/<scene>.png`, with the report
 * of the app beside it as `<scene>.json`. Each scene is tried once; a scene that fails leaves no
 * file, not even the one of an earlier capture, and the others are still captured, unless the app
 * reported nothing at all: the rest then fails too.
 */
export async function captureScenes(
  device: CaptureDevice,
  options: {
    scenes: readonly CaptureScene[]
    locales: readonly CaptureLocale[]
    outputDirectory: string
    timings?: Partial<CaptureTimings>
  },
  deps: CaptureDependencies,
): Promise<CaptureFailure[]> {
  const log = deps.log ?? console.log
  const timings = { ...defaultCaptureTimings, ...options.timings }
  const failures: CaptureFailure[] = []
  for (const named of [options.scenes, options.locales])
    // The file system of a Mac ignores case.
    if (new Set(named.map(({ name }) => name.toLowerCase())).size !== named.length)
      throw new Error("two scenes or two locales have the same name")
  const filesOf = (scene: CaptureScene, locale: CaptureLocale) => {
    const base = join(options.outputDirectory, locale.name, scene.name)
    return { image: `${base}.png`, report: `${base}.json` }
  }
  const discard = ({ image, report }: ReturnType<typeof filesOf>) =>
    Promise.all([image, report].map((file) => rm(file, { force: true })))
  let isSilent = false
  for (const locale of options.locales)
    for (const scene of options.scenes) {
      device.throwIfCancelled?.()
      const files = filesOf(scene, locale)
      if (isSilent) {
        await discard(files)
        const reason = "not tried, as the app reported nothing"
        failures.push({ scene: scene.name, locale: locale.name, reason })
        continue
      }
      await mkdir(dirname(files.image), { recursive: true })
      await discard(files)
      const pending = await mkdtemp(join(options.outputDirectory, ".pending-"))
      try {
        await device.open(scene, locale)
        await waitUntilReady(device, scene, locale, timings, deps)
        const image = await screenshotAtRest(device, pending, timings, deps)
        // A problem can come up while the screen settles.
        const report = await device.readReport()
        if (report) throwOnProblems(report)
        if (
          report?.status !== "ready" ||
          report.scene !== scene.name ||
          report.locale !== locale.name
        )
          throw new Error("the app left the scene while it was captured")
        if (!(await device.isShowingApp())) throw new Error("the app closed while it was captured")
        await writeFile(files.report, `${JSON.stringify(report, null, 2)}\n`)
        await writeFile(files.image, image)
        log(`captured ${files.image}`)
      } catch (error) {
        await discard(files)
        if (error instanceof CaptureCancelledError) throw error
        const reason = error instanceof Error ? error.message : String(error)
        failures.push({ scene: scene.name, locale: locale.name, reason })
        log(`failed ${locale.name}/${scene.name}: ${reason}`)
        isSilent = error instanceof SilentAppError
      } finally {
        await rm(pending, { recursive: true, force: true })
      }
    }
  return failures
}
