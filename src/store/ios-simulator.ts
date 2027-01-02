import { mkdir, readFile, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { CommandExecutionError } from "../cli/runner.js"
import {
  parseCaptureReport,
  type CaptureDependencies,
  type CaptureDevice,
  type CaptureLocale,
  type CaptureScene,
} from "./capture.js"
import { isRunning, takeLock, withSession, type RunToItsEnd } from "./session.js"

export interface IosSimulatorOptions {
  /** A `.app` built for the simulator. */
  appPath: string
  bundleId: string
  /** The name of a simulator device type, such as `iPhone 17 Pro Max`. */
  model: string
  /**
   * A device set of its own, for one capture at a time: the simulators of Xcode and of other tools
   * stay out of reach. One that a killed capture left in the set is deleted by the next capture.
   */
  deviceSet: string
  /** The launch argument that holds the scene, read in the app with `Settings.get(name)`. */
  sceneArgument: string
  /** The file the app writes its report to, in its Documents folder. */
  reportFile: string
  /**
   * The time of the status bar, 9:41 by default. An iPad also shows the date, unless this Xcode
   * refuses dates: the time is then 9:41, and the log says so.
   */
  statusBarTime?: Date
  /**
   * Shows apps full screen on an iPad, without the resize handle of windowed apps. The setting only
   * counts after a restart, which this does.
   */
  fullScreenApps?: boolean
  /** The display to capture on a device with several, as `simctl io enumerate` names it. */
  display?: string
  /**
   * Unfolds a foldable device first, which lights its inner display: the path of `Fold.m`, which the
   * npm package `agent-device` ships in `apple/fold-helper`. simctl cannot move the hinge itself.
   */
  foldHelperSource?: string
}

/** In the time zone of this machine, which its simulators share. simctl wants the milliseconds. */
function localIsoTime(date: Date): string {
  const offset = -date.getTimezoneOffset()
  const two = (value: number) => String(Math.trunc(Math.abs(value))).padStart(2, "0")
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 23)
  return `${local}${offset < 0 ? "-" : "+"}${two(offset / 60)}:${two(offset % 60)}`
}

const statusBar = (time: string) => [
  "--time",
  time,
  "--dataNetwork",
  "wifi",
  "--wifiMode",
  "active",
  "--wifiBars",
  "3",
  "--cellularMode",
  "active",
  "--cellularBars",
  "4",
  "--operatorName",
  "",
  "--batteryState",
  "charged",
  "--batteryLevel",
  "100",
]

const SIMULATOR_NAME = "store-capture"

function capturesIn(list: string): string[] {
  const { devices } = JSON.parse(list) as {
    devices: Record<string, { udid: string; name: string }[]>
  }
  return Object.values(devices)
    .flat()
    .filter(({ name }) => name === SIMULATOR_NAME)
    .map(({ udid }) => udid)
}

/** The angle in the last line of the fold helper, as JSON. */
function hingeAngle(output: string): number | undefined {
  try {
    const reading = JSON.parse(output.trim().split("\n").at(-1) ?? "") as {
      angleValid?: boolean
      angleDegrees?: number
    }
    return reading.angleValid ? reading.angleDegrees : undefined
  } catch {
    return undefined
  }
}

/**
 * Creates a simulator, installs the app, hands it to `use`, and deletes the simulator, also after
 * an error, a SIGINT or a SIGTERM.
 */
export async function withIosSimulator<T>(
  options: IosSimulatorOptions,
  deps: CaptureDependencies,
  use: (device: CaptureDevice) => Promise<T>,
): Promise<T> {
  const { sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) } = deps
  const deviceSet = resolve(options.deviceSet)
  await mkdir(deviceSet, { recursive: true })
  return withSession(deps.runner, async (session) => {
    const lock = await takeLock(`${deviceSet}.lock`)
    session.onEnd(lock.release)
    const inSet = (args: string[]) => ["simctl", "--set", deviceSet, ...args]
    const simctl = (...args: string[]) => session.run("xcrun", inSet(args))
    const removeCaptures = async (run: RunToItsEnd) => {
      const { stdout } = await run("xcrun", inSet(["list", "devices", "--json"]))
      for (const udid of capturesIn(stdout)) {
        // A simulator that is not running refuses to shut down, and can be deleted all the same.
        await run("xcrun", inSet(["shutdown", udid])).catch(() => undefined)
        await run("xcrun", inSet(["delete", udid]))
      }
    }

    // The lock makes every simulator of that name in the set a leftover.
    await removeCaptures(session.runWhole)
    session.onEnd(removeCaptures)
    const { stdout } = await session.runWhole(
      "xcrun",
      inSet(["create", SIMULATOR_NAME, options.model]),
    )
    const udid = stdout.trim()

    await simctl("boot", udid)
    await simctl("bootstatus", udid, "-b")
    if (options.fullScreenApps) {
      for (const key of ["SBChamoisWindowingEnabled", "SBMedusaMultitaskingEnabled"])
        await simctl(
          ...["spawn", udid, "defaults", "write", "com.apple.springboard", key],
          ...["-bool", "false"],
        )
      await simctl("shutdown", udid)
      await simctl("boot", udid)
      await simctl("bootstatus", udid, "-b")
    }
    if (options.foldHelperSource) {
      const helper = `${deviceSet}.fold-helper`
      await session.run("xcrun", [
        "--sdk",
        "iphonesimulator",
        "clang",
        "-mios-simulator-version-min=15.0",
        "-fobjc-arc",
        "-framework",
        "Foundation",
        "-framework",
        "IOKit",
        options.foldHelperSource,
        "-o",
        helper,
      ])
      await simctl("spawn", udid, helper, "set", "open")
      await sleep(3000)
      const reading = await simctl("spawn", udid, helper, "hinge", "0")
      const angle = hingeAngle(reading.stdout)
      if (angle === undefined || angle < 179)
        throw new Error(`the device did not unfold: its hinge is at ${angle ?? "no known"} degrees`)
    }
    const setStatusBar = (time: string) =>
      simctl("status_bar", udid, "override", ...statusBar(time))
    if (options.statusBarTime)
      await setStatusBar(localIsoTime(options.statusBarTime)).catch((error: unknown) => {
        if (!(error instanceof CommandExecutionError)) throw error
        const { log = console.log } = deps
        log(`simctl refused the date of the status bar: ${error.stderr.trim()}`)
        return setStatusBar("9:41")
      })
    else await setStatusBar("9:41")
    await simctl("install", udid, options.appPath)
    const container = await simctl("get_app_container", udid, options.bundleId, "data")
    const report = join(container.stdout.trim(), "Documents", options.reportFile)
    const displayArgs = options.display ? [`--display=${options.display}`] : []

    let appProcess: number | undefined
    return use({
      throwIfCancelled: session.throwIfCancelled,
      async open(scene: CaptureScene, locale: CaptureLocale) {
        // An app that is still running could write its old report again. simctl fails when none is.
        if (isRunning(appProcess)) {
          await simctl("terminate", udid, options.bundleId)
          // A launch while iOS still goes back to its home screen can leave the launch image on top.
          await sleep(2000)
        }
        await rm(report, { force: true })
        await simctl("ui", udid, "appearance", scene.appearance ?? "light")
        const launch = await simctl(
          "launch",
          "--terminate-running-process",
          udid,
          options.bundleId,
          `-${options.sceneArgument}`,
          scene.name,
          "-AppleLanguages",
          `(${locale.tag})`,
          "-AppleLocale",
          locale.tag.replace("-", "_"),
        )
        appProcess = Number(launch.stdout.trim().split(": ").at(-1))
      },
      async readReport() {
        session.throwIfCancelled()
        return parseCaptureReport(await readFile(report, "utf8").catch(() => undefined))
      },
      // The processes of a simulator are processes of the Mac.
      isShowingApp: async () => isRunning(appProcess),
      async screenshot(path) {
        await simctl("io", udid, "screenshot", "--type=png", ...displayArgs, path)
      },
    })
  })
}
