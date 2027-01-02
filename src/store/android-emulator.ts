import { spawn } from "node:child_process"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  parseCaptureReport,
  type CaptureDependencies,
  type CaptureDevice,
  type CaptureLocale,
  type CaptureScene,
} from "./capture.js"
import { takeLock, withSession } from "./session.js"

export interface AndroidScreen {
  width: number
  height: number
  /** Dots per inch: `width / (density / 160)` is the width the app lays out for. */
  density: number
}

export interface AndroidEmulatorOptions {
  apkPath: string
  applicationId: string
  /**
   * An existing Android virtual device, for captures only: its settings are changed, and it keeps
   * them and the app.
   */
  avd: string
  /**
   * The console port of the emulator, an even number of its own on a shared machine. From 5586 up,
   * the adb servers of other tools do not look for it.
   */
  port: number
  /** A deep link of the app, with `{scene}` where the name goes. */
  sceneUrl: string
  /** What the app puts before its report in the log. */
  reportPrefix: string
  /** `adb` and `emulator`, found on the PATH by default. */
  adb?: string
  emulator?: string
  /**
   * A port of its own for an adb server of its own: the one of the user, on 5037, and the devices
   * it holds stay out of reach.
   */
  adbServerPort: number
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
  child.on("error", () => (gone ||= child.pid === undefined))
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

/** Whether anything may be there: only a refused connection is a free port. */
const isListening = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" })
    const answer = (listening: boolean) => {
      socket.destroy()
      resolve(listening)
    }
    socket.once("connect", () => answer(true))
    socket.once("error", (error: NodeJS.ErrnoException) => answer(error.code !== "ECONNREFUSED"))
    socket.setTimeout(2000, () => answer(true))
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
    lockDirectory?: string
  },
  use: (device: AndroidCaptureDevice) => Promise<T>,
): Promise<T> {
  const {
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
    startEmulator = spawnEmulator,
    portInUse = isListening,
    lockDirectory = tmpdir(),
  } = deps
  const { adbServerPort, port } = options
  const merged: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    // The emulator registers with this server.
    ANDROID_ADB_SERVER_PORT: String(adbServerPort),
    // The server looks for no other device: not on USB, not on the network, no other emulator.
    ADB_USB: "0",
    ADB_MDNS: "0",
    ADB_MDNS_AUTO_CONNECT: "0",
    ADB_EMU: "0",
  }
  // Each of these could name another machine.
  const {
    ADB_SERVER_SOCKET: _socket,
    ANDROID_ADB_SERVER_ADDRESS: _address,
    ADBHOST: _host,
    ...env
  } = merged
  const adbCommand = options.adb ?? "adb"
  const server = ["-P", String(adbServerPort)]
  const serial = `emulator-${port}`

  return withSession(deps.runner, async (session) => {
    /**
     * Holds a port until what listens on it has stopped: a lock that stays behind tells the next
     * capture that this one left something there.
     */
    const claim = async (claimed: number, reclaim: () => Promise<unknown>) => {
      const lock = await takeLock(join(lockDirectory, `store-capture-port-${claimed}.lock`))
      if (lock.isTakenOver && (await portInUse(claimed))) {
        await reclaim()
        const deadline = now() + 15_000
        while ((await portInUse(claimed)) && now() < deadline) await sleep(500)
      }
      if (await portInUse(claimed)) {
        if (!lock.isTakenOver) await lock.release()
        throw new Error(`port ${claimed} is taken by another program`)
      }
      return lock
    }
    const killServer = [...server, "kill-server"]
    const serverLock = await claim(adbServerPort, () =>
      session.runWhole(adbCommand, killServer, { env }),
    )
    session.onEnd(async (run) => {
      await run(adbCommand, killServer, { env })
      await serverLock.release()
    })
    const emulatorLock = await claim(port, async () => {
      const console = [...server, "-s", serial, "emu"]
      const name = await session.run(adbCommand, [...console, "avd", "name"], { env })
      if (name.stdout.split(/\r?\n/)[0] === options.avd)
        await session.runWhole(adbCommand, [...console, "kill"], { env })
    })
    let hasStarted = false
    session.onEnd(async () => {
      if (!hasStarted) await emulatorLock.release()
    })
    await session.run(adbCommand, [...server, "start-server"], { env })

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
    hasStarted = true
    // Once this emulator is gone, its serial can be the one of another.
    const throwIfGone = () => {
      session.throwIfCancelled()
      if (emulator.exited()) throw new Error("the emulator stopped")
    }
    const adbWithin = async (timeoutMs: number | undefined, ...args: string[]) => {
      throwIfGone()
      const result = await session.run(adbCommand, [...server, "-s", serial, ...args], {
        env,
        timeoutMs,
      })
      throwIfGone()
      return result
    }
    const adb = (...args: string[]) => adbWithin(undefined, ...args)
    const shell = (...args: string[]) => adb("shell", ...args)
    session.onEnd(async () => {
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (emulator.exited()) break
        emulator.stop(signal)
        const deadline = now() + 15_000
        while (!emulator.exited() && now() < deadline) await sleep(500)
      }
      if (!emulator.exited()) throw new Error("the emulator does not stop")
      await emulatorLock.release()
    })

    const deadline = now() + (options.bootTimeoutMs ?? 300_000)
    for (;;) {
      throwIfGone()
      const left = deadline - now()
      if (left <= 0) throw new Error("the emulator did not start in time")
      // adb fails until the device answers.
      const answer = await adbWithin(
        Math.min(left, 10_000),
        "shell",
        "getprop",
        "sys.boot_completed",
      ).catch(() => undefined)
      if (answer?.stdout.trim() === "1") break
      await sleep(Math.min(2000, Math.max(0, deadline - now())))
    }
    const avd = await adb("emu", "avd", "name")
    if (avd.stdout.split(/\r?\n/)[0] !== options.avd)
      throw new Error(`${serial} is not the emulator of this capture`)
    for (const scale of [
      "window_animation_scale",
      "transition_animation_scale",
      "animator_duration_scale",
    ])
      await shell("settings", "put", "global", scale, "0")
    await shell("settings", "put", "global", "sysui_demo_allowed", "1")
    await adb("install", "-r", "-g", options.apkPath)

    return use({
      throwIfCancelled: session.throwIfCancelled,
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
        // Last, as a new appearance draws the status bar again, without its demo.
        for (const command of demoCommands) await shell(...DEMO, ...command)
      },
      async readReport() {
        const { stdout } = await adb("logcat", "-d", "-v", "raw")
        return lastReportInLog(stdout, options.reportPrefix)
      },
      async isShowingApp() {
        const { stdout } = await shell("dumpsys", "window")
        const focus = stdout.split("\n").find((line) => line.includes("mCurrentFocus"))
        return focus?.includes(` ${options.applicationId}/`) ?? false
      },
      async screenshot(path) {
        const onDevice = "/data/local/tmp/store-capture.png"
        await shell("screencap", "-p", onDevice)
        await adb("pull", onDevice, path)
      },
    })
  })
}
