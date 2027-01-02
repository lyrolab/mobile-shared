import { mkdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import {
  parseCaptureReport,
  type CaptureDependencies,
  type CaptureDevice,
  type CaptureLocale,
  type CaptureScene,
} from "./capture.js"
import { withSession } from "./session.js"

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

const SIMULATOR_NAME = "store-capture"

function leftovers(list: string): string[] {
  const { devices } = JSON.parse(list) as {
    devices: Record<string, { udid: string; name: string }[]>
  }
  return Object.values(devices)
    .flat()
    .filter(({ name }) => name === SIMULATOR_NAME)
    .map(({ udid }) => udid)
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
  await mkdir(options.deviceSet, { recursive: true })
  return withSession(deps.runner, async (session, onEnd) => {
    const inSet = (args: string[]) => ["simctl", "--set", options.deviceSet, ...args]
    const simctl = (...args: string[]) => session.run("xcrun", inSet(args))
    const remove = async (udid: string) => {
      // A simulator that is not running refuses to shut down, and can be deleted all the same.
      await session.cleanUp("xcrun", inSet(["shutdown", udid])).catch(() => undefined)
      await session.cleanUp("xcrun", inSet(["delete", udid]))
    }

    const existing = await simctl("list", "devices", "--json")
    for (const udid of leftovers(existing.stdout)) await remove(udid)
    const { stdout } = await simctl("create", SIMULATOR_NAME, options.model)
    const udid = stdout.trim()
    onEnd(() => remove(udid))

    await simctl("boot", udid)
    await simctl("bootstatus", udid, "-b")
    await simctl("status_bar", udid, "override", ...statusBar(options.statusBarTime ?? "9:41"))
    await simctl("install", udid, options.appPath)
    const container = await simctl("get_app_container", udid, options.bundleId, "data")
    const report = join(container.stdout.trim(), "Documents", options.reportFile)
    const displayArgs = options.display ? [`--display=${options.display}`] : []

    return use({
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
        session.throwIfCancelled()
        return parseCaptureReport(await readFile(report, "utf8").catch(() => undefined))
      },
      async screenshot(path) {
        await simctl("io", udid, "screenshot", "--type=png", ...displayArgs, path)
      },
    })
  })
}
