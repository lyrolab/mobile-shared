import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CommandRunner, RunCommandOptions } from "../../src/cli/runner.js"
import {
  captureScenes,
  lastReportInLog,
  parseCaptureReport,
  withAndroidEmulator,
  withIosSimulator,
  type CaptureDevice,
  type CaptureReport,
} from "../../src/store/index.js"

let directory: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "store-capture-"))
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

function virtualTime() {
  let time = 0
  return {
    now: () => time,
    sleep: async (milliseconds: number) => {
      time += milliseconds
    },
  }
}

const english = { name: "en", tag: "en-US" }
const french = { name: "fr", tag: "fr-FR" }
const ready = (scene: string, locale = "en", problems: string[] = []): CaptureReport => ({
  status: "ready",
  scene,
  locale,
  problems,
})

function fakeDevice(
  reports: (scene: string, locale: string, look: number) => CaptureReport | undefined,
  frames: (shot: number) => string = () => "still",
): CaptureDevice & { opened: string[] } {
  let scene = ""
  let locale = ""
  let look = 0
  let shot = 0
  const opened: string[] = []
  return {
    opened,
    open: async (nextScene, nextLocale) => {
      scene = nextScene.name
      locale = nextLocale.name
      look = 0
      opened.push(`${locale}/${scene}`)
    },
    readReport: async () => reports(scene, locale, look++),
    screenshot: async (path) => writeFileSync(path, frames(shot++)),
  }
}

const run = (
  device: CaptureDevice,
  scenes: string[],
  locales = [english],
  log: (message: string) => void = () => {},
) =>
  captureScenes(
    device,
    { scenes: scenes.map((name) => ({ name })), locales, outputDirectory: directory },
    { runner: { run: vi.fn() }, log, ...virtualTime() },
  )

describe("captureScenes", () => {
  it("captures every scene in every language once the app is ready", async () => {
    const device = fakeDevice((scene, locale, look) =>
      look < 3 ? { ...ready(scene, locale), status: "opening" } : ready(scene, locale),
    )
    expect(await run(device, ["home", "chat"], [english, french])).toEqual([])
    expect(device.opened).toEqual(["en/home", "en/chat", "fr/home", "fr/chat"])
    expect(readFileSync(join(directory, "fr", "chat.png"), "utf8")).toBe("still")
  })

  it("keeps what the app says about the screen beside the image", async () => {
    const device = fakeDevice((scene) => ({ ...ready(scene), lift: { x: 0.5 } }))
    await run(device, ["home"])
    const report = JSON.parse(readFileSync(join(directory, "en", "home.json"), "utf8")) as object
    expect(report).toMatchObject({ scene: "home", lift: { x: 0.5 } })
  })

  it("waits for the screen to stop moving", async () => {
    const device = fakeDevice(
      (scene) => ready(scene),
      (shot) => (shot < 4 ? `frame ${shot}` : "at rest"),
    )
    expect(await run(device, ["home"])).toEqual([])
    expect(readFileSync(join(directory, "en", "home.png"), "utf8")).toBe("at rest")
  })

  it.each([
    ["reports a problem", (s: string) => ready(s, "en", ["No data for GET /x"]), "No data for GET"],
    ["fails", (s: string) => ({ ...ready(s), status: "failed" as const }), "could not open"],
    ["is in another language", (s: string) => ready(s, "fr"), 'in "fr", expected "en"'],
    ["still shows another scene", () => ready("other"), "not ready after 60 s, last report"],
    ["says nothing", () => undefined, "the app reported nothing"],
  ])("leaves no image and goes on when the app %s", async (_, reportOf, reason) => {
    const device = fakeDevice((scene) => (scene === "bad" ? reportOf(scene) : ready(scene)))
    const failures = await run(device, ["bad", "good"])
    expect(failures).toEqual([
      { scene: "bad", locale: "en", reason: expect.stringContaining(reason) },
    ])
    expect(device.opened).toEqual(["en/bad", "en/good"])
    expect(existsSync(join(directory, "en", "bad.png"))).toBe(false)
    expect(existsSync(join(directory, "en", "good.png"))).toBe(true)
  })

  it("removes the capture of an earlier run when a scene fails", async () => {
    await run(
      fakeDevice((scene) => ready(scene)),
      ["home"],
    )
    const device = fakeDevice((scene) => ready(scene, "en", ["No data"]))
    expect(await run(device, ["home"])).toHaveLength(1)
    expect(readdirSync(join(directory, "en"))).toEqual([])
    expect(readdirSync(directory)).toEqual(["en"])
  })

  it("fails on a problem reported before or after the scene was ready", async () => {
    const problem = (scene: string) => ready(scene, "en", ["No data"])
    const before = fakeDevice((scene, _, look) =>
      look === 0 ? { ...problem(scene), status: "opening" } : ready(scene),
    )
    const after = fakeDevice((scene, _, look) => (look === 0 ? ready(scene) : problem(scene)))
    expect((await run(before, ["home"]))[0]?.reason).toBe("No data")
    expect((await run(after, ["home"]))[0]?.reason).toBe("No data")
  })

  it("gives up on a screen that never rests", async () => {
    const device = fakeDevice(
      (scene) => ready(scene),
      (shot) => `frame ${shot}`,
    )
    expect((await run(device, ["home"]))[0]?.reason).toContain("still moves after 15 s")
  })
})

describe("the report of the app", () => {
  it("ignores a file that is missing or half written", () => {
    expect(parseCaptureReport(undefined)).toBeUndefined()
    expect(parseCaptureReport('{"status":"rea')).toBeUndefined()
    expect(parseCaptureReport("null")).toBeUndefined()
  })

  it("is the last one in the log", () => {
    const log = [
      "noise",
      'x [cap] {"status":"opening","scene":"a"}',
      '[cap] {"status":"ready","scene":"a"}',
      "end",
    ]
    expect(lastReportInLog(log.join("\n"), "[cap]")?.status).toBe("ready")
    expect(lastReportInLog("nothing here", "[cap]")).toBeUndefined()
  })
})

function recordingRunner(answer: (line: string) => string | number = () => "") {
  const lines: string[] = []
  const options: (RunCommandOptions | undefined)[] = []
  const runner: CommandRunner = {
    run: async (command, args, runOptions) => {
      const line = [command, ...args].join(" ")
      lines.push(line)
      options.push(runOptions)
      const result = answer(line)
      return typeof result === "number"
        ? { exitCode: result, stdout: "", stderr: "" }
        : { exitCode: 0, stdout: result, stderr: "" }
    },
  }
  return { runner, lines, options }
}

describe("withIosSimulator", () => {
  const options = () => ({
    appPath: "/build/App.app",
    bundleId: "com.example.app",
    model: "iPhone 17 Pro Max",
    deviceSet: join(directory, "devices"),
    sceneArgument: "scene",
    reportFile: "capture.json",
  })
  const listed = (...names: string[]) =>
    JSON.stringify({ devices: { ios: names.map((name, i) => ({ name, udid: `OLD-${i}` })) } })
  const answers = (line: string) =>
    line.includes(" create ")
      ? "UDID-1\n"
      : line.includes("get_app_container")
        ? directory
        : line.includes(" list ")
          ? listed()
          : ""
  const commandsOf = (lines: string[]) => lines.map((line) => line.split(" ").slice(4).join(" "))

  it("works in a device set of its own and deletes the simulator", async () => {
    const { runner, lines, options: runs } = recordingRunner(answers)
    await withIosSimulator(options(), { runner }, (device) =>
      device.open({ name: "home", appearance: "dark" }, french),
    )
    expect(lines.every((line) => line.startsWith(`xcrun simctl --set ${directory}/devices `))).toBe(
      true,
    )
    const commands = commandsOf(lines)
    expect(commands).toContain("ui UDID-1 appearance dark")
    expect(commands).toContain(
      "launch --terminate-running-process UDID-1 com.example.app -scene home -AppleLanguages (fr-FR) -AppleLocale fr_FR",
    )
    expect(commands.slice(-2)).toEqual(["shutdown UDID-1", "delete UDID-1"])
    expect(runs.every((command) => (command?.isolatedTimeoutMs ?? 0) > 0)).toBe(true)
  })

  it("deletes the simulator when something fails, even if it cannot shut down", async () => {
    const { runner, lines } = recordingRunner((line) =>
      line.includes(" install ") || line.includes(" shutdown ") ? 1 : answers(line),
    )
    await expect(withIosSimulator(options(), { runner }, vi.fn())).rejects.toThrow("install")
    expect(lines.at(-1)).toContain("delete UDID-1")
  })

  it("says so when it leaves a simulator behind", async () => {
    const { runner } = recordingRunner((line) => (line.includes(" delete ") ? 1 : answers(line)))
    await expect(withIosSimulator(options(), { runner }, async () => "done")).rejects.toThrow(
      "cleanup failed",
    )
  })

  it("deletes what a killed capture left, and nothing else", async () => {
    const { runner, lines } = recordingRunner((line) =>
      line.includes(" list ") ? listed("store-capture", "Someone's iPhone") : answers(line),
    )
    await withIosSimulator(options(), { runner }, async () => undefined)
    expect(commandsOf(lines).filter((line) => line.startsWith("delete"))).toEqual([
      "delete OLD-0",
      "delete UDID-1",
    ])
  })

  it("deletes the simulator when the capture is cancelled", async () => {
    const { runner, lines } = recordingRunner(answers)
    const listeners = process.listenerCount("SIGTERM")
    await expect(
      withIosSimulator(options(), { runner }, async (device) => {
        process.emit("SIGTERM", "SIGTERM")
        await device.screenshot("/out.png")
      }),
    ).rejects.toThrow("cancelled by SIGTERM")
    expect(commandsOf(lines).at(-1)).toBe("delete UDID-1")
    expect(process.listenerCount("SIGTERM")).toBe(listeners)
  })

  it("captures the display it is given", async () => {
    const { runner, lines } = recordingRunner(answers)
    await withIosSimulator({ ...options(), display: "inner" }, { runner }, (device) =>
      device.screenshot("/out.png"),
    )
    expect(
      lines.some((line) => line.endsWith("screenshot --type=png --display=inner /out.png")),
    ).toBe(true)
  })
})

describe("withAndroidEmulator", () => {
  const options = {
    apkPath: "/build/app.apk",
    applicationId: "com.example.app",
    avd: "store",
    port: 5590,
    sceneUrl: "example:///open?scene={scene}",
    reportPrefix: "[cap]",
    adbServerPort: 5099,
    env: {},
  }

  const fakeEmulator = (stopsOn: NodeJS.Signals[] = ["SIGTERM"]) => {
    let running = true
    const stop = vi.fn((signal: NodeJS.Signals) => {
      if (stopsOn.includes(signal)) running = false
    })
    return { stop, exited: () => !running }
  }
  const nobody = async () => false

  it("waits for the boot, opens a scene and stops its own emulator and adb server", async () => {
    let looks = 0
    const { runner, lines } = recordingRunner((line) =>
      line.includes("boot_completed") ? (looks++ < 2 ? 1 : "1\n") : "",
    )
    const emulator = fakeEmulator()
    await withAndroidEmulator(
      options,
      { ...virtualTime(), runner, startEmulator: () => emulator, portInUse: nobody },
      async (device) => {
        await device.setScreen({ width: 1440, height: 2560, density: 560 })
        await device.open({ name: "today's" }, french)
      },
    )
    expect(lines).toContain("adb -P 5099 -s emulator-5590 shell wm size 1440x2560")
    expect(lines).toContain(
      "adb -P 5099 -s emulator-5590 shell cmd locale set-app-locales com.example.app --locales fr-FR",
    )
    expect(lines.some((line) => line.includes(`'example:///open?scene=today'\\''s'`))).toBe(true)
    expect(emulator.stop.mock.calls).toEqual([["SIGTERM"]])
    expect(lines.at(-1)).toBe("adb -P 5099 kill-server")
  })

  it("touches neither an emulator nor an adb server of someone else", async () => {
    const { runner, lines } = recordingRunner(() => "1")
    const startEmulator = vi.fn()
    await expect(
      withAndroidEmulator(
        options,
        { ...virtualTime(), runner, startEmulator, portInUse: async () => true },
        vi.fn(),
      ),
    ).rejects.toThrow("port 5590 is taken")
    expect(startEmulator).not.toHaveBeenCalled()

    await withAndroidEmulator(
      options,
      {
        ...virtualTime(),
        runner,
        startEmulator: () => fakeEmulator(),
        portInUse: async (port) => port === 5099,
      },
      async () => undefined,
    )
    expect(lines.some((line) => line.includes("kill"))).toBe(false)
  })

  it("stops an emulator that never starts, by force when it must", async () => {
    const emulator = fakeEmulator(["SIGKILL"])
    const { runner } = recordingRunner((line) => (line.includes("boot_completed") ? 1 : ""))
    await expect(
      withAndroidEmulator(
        options,
        { ...virtualTime(), runner, startEmulator: () => emulator, portInUse: nobody },
        vi.fn(),
      ),
    ).rejects.toThrow("did not start in time")
    expect(emulator.stop.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]])
  })
})
