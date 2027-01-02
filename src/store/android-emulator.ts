import { spawn } from "node:child_process"
import { runOrThrow } from "../cli/runner.js"
import {
  parseCaptureReport,
  type CaptureDependencies,
  type CaptureDevice,
  type CaptureLocale,
  type CaptureScene,
} from "./capture.js"

export interface AndroidScreen {
  width: number
  height: number
  /** Dots per inch: `width / (density / 160)` is the width the app lays out for. */
  density: number
}

export interface AndroidEmulatorOptions {
  apkPath: string
  applicationId: string
  /** An existing Android virtual device. */
  avd: string
  /** The console port of the emulator, an even number of its own on a shared machine. */
  port: number
  /** A deep link of the app, with `{scene}` where the name goes. */
  sceneUrl: string
  /** What the app puts before its report in the log. */
  reportPrefix: string
  /** `adb` and `emulator`, found on the PATH by default. */
  adb?: string
  emulator?: string
  /** A port of its own for the adb server keeps the devices of other tools out of reach. */
  adbServerPort?: number
  env?: NodeJS.ProcessEnv
  bootTimeoutMs?: number
}

export interface AndroidCaptureDevice extends CaptureDevice {
  /** One emulator takes the shape of every phone, tablet and foldable. */
  setScreen(screen: AndroidScreen): Promise<void>
}

export type StartEmulator = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => { stop: () => void; exited: () => boolean }

const spawnEmulator: StartEmulator = (command, args, env) => {
  const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "inherit"] })
  let gone = false
  child.on("error", () => (gone = true))
  child.on("exit", () => (gone = true))
  return { stop: () => void child.kill("SIGKILL"), exited: () => gone }
}

const DEMO = ["am", "broadcast", "-a", "com.android.systemui.demo", "-e", "command"]
const demoCommands = [
  ["enter"],
  ["clock", "-e", "hhmm", "0941"],
  ["battery", "-e", "level", "100", "-e", "plugged", "false"],
  ["network", "-e", "wifi", "show", "-e", "level", "4", "-e", "fully", "true"],
  ["network", "-e", "mobile", "show", "-e", "level", "4", "-e", "datatype", "none"],
  ["notifications", "-e", "visible", "false"],
]

/** The last report the app wrote in a `logcat` output. */
export function lastReportInLog(log: string, prefix: string) {
  const line = log.split("\n").findLast((entry) => entry.includes(prefix))
  return parseCaptureReport(line?.slice(line.indexOf(prefix) + prefix.length).trim())
}

/** Starts an emulator, installs the app, hands it to `use`, and always stops the emulator. */
export async function withAndroidEmulator<T>(
  options: AndroidEmulatorOptions,
  deps: CaptureDependencies & { startEmulator?: StartEmulator },
  use: (device: AndroidCaptureDevice) => Promise<T>,
): Promise<T> {
  const {
    runner,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
  } = deps
  const env = {
    ...(options.env ?? process.env),
    ...(options.adbServerPort ? { ANDROID_ADB_SERVER_PORT: String(options.adbServerPort) } : {}),
  }
  const adbCommand = options.adb ?? "adb"
  const serial = `emulator-${options.port}`
  const adb = (...args: string[]) =>
    runOrThrow(runner, adbCommand, ["-s", serial, ...args], { streamOutput: false, env })
  const shell = (...args: string[]) => adb("shell", ...args)

  const emulator = (deps.startEmulator ?? spawnEmulator)(
    options.emulator ?? "emulator",
    [
      "-avd",
      options.avd,
      "-port",
      String(options.port),
      "-no-window",
      "-no-audio",
      "-no-boot-anim",
      "-no-snapshot",
      "-gpu",
      "auto",
    ],
    env,
  )
  try {
    const deadline = now() + (options.bootTimeoutMs ?? 300_000)
    for (;;) {
      if (emulator.exited()) throw new Error("the emulator stopped while starting")
      if (now() > deadline) throw new Error("the emulator did not start in time")
      const answer = await runner.run(
        adbCommand,
        ["-s", serial, "shell", "getprop", "sys.boot_completed"],
        { streamOutput: false, env },
      )
      if (answer.exitCode === 0 && answer.stdout.trim() === "1") break
      await sleep(2000)
    }
    for (const scale of ["window_animation_scale", "transition_animation_scale"])
      await shell("settings", "put", "global", scale, "0")
    await shell("settings", "put", "global", "sysui_demo_allowed", "1")
    await adb("install", "-r", "-g", options.apkPath)

    return await use({
      async setScreen({ width, height, density }) {
        await shell("wm", "size", `${width}x${height}`)
        await shell("wm", "density", String(density))
        await sleep(3000)
      },
      async open(scene: CaptureScene, locale: CaptureLocale) {
        await shell("am", "force-stop", options.applicationId)
        await shell("cmd", "uimode", "night", scene.appearance === "dark" ? "yes" : "no")
        await shell(
          "cmd",
          "locale",
          "set-app-locales",
          options.applicationId,
          "--locales",
          locale.tag,
        )
        for (const command of demoCommands) await shell(...DEMO, ...command)
        await adb("logcat", "-c")
        const url = options.sceneUrl.replaceAll("{scene}", encodeURIComponent(scene.name))
        await shell(
          "am",
          "start",
          "-W",
          "-a",
          "android.intent.action.VIEW",
          "-d",
          `'${url}'`,
          options.applicationId,
        )
      },
      async readReport() {
        const { stdout } = await adb("logcat", "-d", "-v", "raw")
        return lastReportInLog(stdout, options.reportPrefix)
      },
      async screenshot(path) {
        const onDevice = "/data/local/tmp/store-capture.png"
        await shell("screencap", "-p", onDevice)
        await adb("pull", onDevice, path)
      },
    })
  } finally {
    await runner
      .run(adbCommand, ["-s", serial, "emu", "kill"], { streamOutput: false, env })
      .catch(() => undefined)
    const deadline = now() + 20_000
    while (!emulator.exited() && now() < deadline) await sleep(500)
    if (!emulator.exited()) emulator.stop()
  }
}
