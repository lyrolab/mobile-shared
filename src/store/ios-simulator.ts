import { mkdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { runOrThrow } from "../cli/runner.js"
import {
  parseCaptureReport,
  type CaptureDependencies,
  type CaptureDevice,
  type CaptureLocale,
  type CaptureScene,
} from "./capture.js"

export interface IosSimulatorOptions {
  /** A `.app` built for the simulator. */
  appPath: string
  bundleId: string
  /** The name of a simulator device type, such as `iPhone 17 Pro Max`. */
  model: string
  /**
   * A device set of its own: the simulators of Xcode and of other tools stay out of reach, and
   * theirs out of this one's.
   */
  deviceSet: string
  /** The launch argument that holds the scene, read in the app with `Settings.get(name)`. */
  sceneArgument: string
  /** The file the app writes its report to, in its Documents folder. */
  reportFile: string
  /** The date and time of the status bar, ISO 8601. An iPad shows the date too. */
  statusBarTime?: string
  /** The display to capture on a device with several, as `simctl io enumerate` names it. */
  display?: string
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

/** Creates a simulator, installs the app, hands it to `use`, and always deletes the simulator. */
export async function withIosSimulator<T>(
  options: IosSimulatorOptions,
  deps: CaptureDependencies,
  use: (device: CaptureDevice) => Promise<T>,
): Promise<T> {
  const { runner } = deps
  const simctl = (...args: string[]) =>
    runOrThrow(runner, "xcrun", ["simctl", "--set", options.deviceSet, ...args], {
      streamOutput: false,
    })
  await mkdir(options.deviceSet, { recursive: true })
  const { stdout } = await simctl("create", "store-capture", options.model)
  const udid = stdout.trim()
  try {
    await simctl("boot", udid)
    await simctl("bootstatus", udid, "-b")
    await simctl("status_bar", udid, "override", ...statusBar(options.statusBarTime ?? "9:41"))
    await simctl("install", udid, options.appPath)
    const container = await simctl("get_app_container", udid, options.bundleId, "data")
    const report = join(container.stdout.trim(), "Documents", options.reportFile)
    const displayArgs = options.display ? [`--display=${options.display}`] : []

    return await use({
      async open(scene: CaptureScene, locale: CaptureLocale) {
        await rm(report, { force: true })
        await simctl("ui", udid, "appearance", scene.appearance ?? "light")
        await simctl(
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
      },
      async readReport() {
        return parseCaptureReport(await readFile(report, "utf8").catch(() => undefined))
      },
      async screenshot(path) {
        await simctl("io", udid, "screenshot", "--type=png", ...displayArgs, path)
      },
    })
  } finally {
    const stop = (...args: string[]) =>
      runner.run("xcrun", ["simctl", "--set", options.deviceSet, ...args], { streamOutput: false })
    await stop("shutdown", udid)
    await stop("delete", udid)
  }
}
