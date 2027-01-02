import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
  const answers = (line: string) =>
    line.includes(" create ") ? "UDID-1\n" : line.includes("get_app_container") ? directory : ""

  it("works in a device set of its own and deletes the simulator", async () => {
    const { runner, lines } = recordingRunner(answers)
    await withIosSimulator(options(), { runner }, (device) =>
      device.open({ name: "home", appearance: "dark" }, french),
    )
    expect(lines.every((line) => line.startsWith(`xcrun simctl --set ${directory}/devices `))).toBe(
      true,
    )
    const commands = lines.map((line) => line.split(" ").slice(4).join(" "))
    expect(commands).toContain("ui UDID-1 appearance dark")
    expect(commands).toContain(
      "launch --terminate-running-process UDID-1 com.example.app -scene home -AppleLanguages (fr-FR) -AppleLocale fr_FR",
    )
    expect(commands.slice(-2)).toEqual(["shutdown UDID-1", "delete UDID-1"])
  })

  it("deletes the simulator when something fails", async () => {
    const { runner, lines } = recordingRunner((line) =>
      line.includes(" install ") ? 1 : answers(line),
    )
    await expect(withIosSimulator(options(), { runner }, vi.fn())).rejects.toThrow("exit code 1")
    expect(lines.at(-1)).toContain("delete UDID-1")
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

  it("waits for the boot, opens a scene and stops the emulator", async () => {
    let looks = 0
    const {
      runner,
      lines,
      options: runs,
    } = recordingRunner((line) =>
      line.includes("boot_completed") ? (looks++ < 2 ? 1 : "1\n") : "",
    )
    let running = true
    const startEmulator = vi.fn(() => ({ stop: vi.fn(), exited: () => !running }))
    await withAndroidEmulator(
      options,
      {
        ...virtualTime(),
        startEmulator,
        runner: {
          run: (command, args, runOptions) => {
            if (args.includes("kill")) running = false
            return runner.run(command, args, runOptions)
          },
        },
      },
      async (device) => {
        await device.setScreen({ width: 1440, height: 2560, density: 560 })
        await device.open({ name: "home" }, french)
      },
    )
    expect(lines).toContain("adb -s emulator-5590 shell wm size 1440x2560")
    expect(lines).toContain(
      "adb -s emulator-5590 shell cmd locale set-app-locales com.example.app --locales fr-FR",
    )
    expect(lines.some((line) => line.includes("'example:///open?scene=home'"))).toBe(true)
    expect(lines.at(-1)).toBe("adb -s emulator-5590 emu kill")
    expect(runs.every((command) => command?.env?.ANDROID_ADB_SERVER_PORT === "5099")).toBe(true)
  })

  it("stops an emulator that never starts", async () => {
    const stop = vi.fn()
    const { runner } = recordingRunner((line) => (line.includes("boot_completed") ? 1 : ""))
    await expect(
      withAndroidEmulator(
        options,
        { ...virtualTime(), runner, startEmulator: () => ({ stop, exited: () => false }) },
        vi.fn(),
      ),
    ).rejects.toThrow("did not start in time")
    expect(stop).toHaveBeenCalled()
  })
})
