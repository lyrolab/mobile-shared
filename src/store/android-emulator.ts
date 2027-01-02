import { spawn } from "node:child_process"
import { connect } from "node:net"
import {
  parseCaptureReport,
  type CaptureDependencies,
  type CaptureDevice,
  type CaptureLocale,
  type CaptureScene,
} from "./capture.js"
import { withSession } from "./session.js"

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
) => { stop: (signal: NodeJS.Signals) => void; exited: () => boolean }

const spawnEmulator: StartEmulator = (command, args, env) => {
  const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "inherit"] })
  let gone = false
  child.on("error", () => (gone = true))
  child.on("exit", () => (gone = true))
  return { stop: (signal) => void child.kill(signal), exited: () => gone }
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

const isListening = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" })
    const answer = (listening: boolean) => {
      socket.destroy()
      resolve(listening)
    }
    socket.once("connect", () => answer(true))
    socket.once("error", () => answer(false))
    socket.setTimeout(2000, () => answer(false))
  })

/** One word for the shell of the device. */
const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

/**
 * Starts an emulator, installs the app, hands it to `use`, and stops the emulator, also after an
 * error, a SIGINT or a SIGTERM.
 */
export async function withAndroidEmulator<T>(
  options: AndroidEmulatorOptions,
  deps: CaptureDependencies & {
    startEmulator?: StartEmulator
    portInUse?: (port: number) => Promise<boolean>
  },
  use: (device: AndroidCaptureDevice) => Promise<T>,
): Promise<T> {
  const {
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
    startEmulator = spawnEmulator,
    portInUse = isListening,
  } = deps
  const { adbServerPort, port } = options
  const merged: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    // The emulator registers with this server.
    ...(adbServerPort ? { ANDROID_ADB_SERVER_PORT: String(adbServerPort) } : {}),
  }
  // ADB_SERVER_SOCKET would win over the port.
  const { ADB_SERVER_SOCKET: _, ...env } = merged
  const adbCommand = options.adb ?? "adb"
  const server = adbServerPort ? ["-P", String(adbServerPort)] : []
  const serial = `emulator-${port}`

  return withSession(deps.runner, async (session, onEnd) => {
    const adb = (...args: string[]) =>
      session.run(adbCommand, [...server, "-s", serial, ...args], env)
    const shell = (...args: string[]) => adb("shell", ...args)

    // An emulator that already answers on this port is someone else's.
    if (await portInUse(port)) throw new Error(`port ${port} is taken by another emulator`)
    if (adbServerPort && !(await portInUse(adbServerPort)))
      onEnd(async () => {
        await session.cleanUp(adbCommand, [...server, "kill-server"], env)
      })

    const emulator = startEmulator(
      options.emulator ?? "emulator",
      [
        "-avd",
        options.avd,
        "-port",
        String(port),
        "-no-window",
        "-no-audio",
        "-no-boot-anim",
        "-no-snapshot",
        "-gpu",
        "auto",
      ],
      env,
    )
    onEnd(async () => {
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (emulator.exited()) return
        emulator.stop(signal)
        const deadline = now() + 15_000
        while (!emulator.exited() && now() < deadline) await sleep(500)
      }
      if (!emulator.exited()) throw new Error("the emulator does not stop")
    })

    const deadline = now() + (options.bootTimeoutMs ?? 300_000)
    for (;;) {
      session.throwIfCancelled()
      if (emulator.exited()) throw new Error("the emulator stopped while starting")
      if (now() > deadline) throw new Error("the emulator did not start in time")
      // adb fails until the device answers.
      const answer = await shell("getprop", "sys.boot_completed").catch(() => undefined)
      if (answer?.stdout.trim() === "1") break
      await sleep(2000)
    }
    for (const scale of [
      "window_animation_scale",
      "transition_animation_scale",
      "animator_duration_scale",
    ])
      await shell("settings", "put", "global", scale, "0")
    await shell("settings", "put", "global", "sysui_demo_allowed", "1")
    await adb("install", "-r", "-g", options.apkPath)

    return use({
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
          quoted(url),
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
  })
}
