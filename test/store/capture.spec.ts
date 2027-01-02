import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CommandRunner, RunCommandOptions } from "../../src/cli/runner.js"
import {
  captureScenes,
  CaptureCancelledError,
  encodeOpaquePng,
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

/** A one pixel image whose colour stands for `text`. */
const frame = (text: string) => {
  const [r = 0, g = 0, b = 0] = createHash("sha256").update(text).digest()
  return encodeOpaquePng({
    width: 1,
    height: 1,
    rgba: new Uint8Array([r, g, b, 255]),
  })
}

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
  frames: (shot: number) => Buffer | undefined = () => frame("still"),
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
    isShowingApp: async () => true,
    readReport: async () => reports(scene, locale, look++),
    screenshot: async (path) => {
      const image = frames(shot++)
      if (image) writeFileSync(path, image)
    },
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
    {
      scenes: scenes.map((name) => ({ name })),
      locales,
      outputDirectory: directory,
    },
    { runner: { run: vi.fn() }, log, ...virtualTime() },
  )

describe("captureScenes", () => {
  it("captures every scene in every language once the app is ready", async () => {
    const device = fakeDevice((scene, locale, look) =>
      look < 3 ? { ...ready(scene, locale), status: "opening" } : ready(scene, locale),
    )
    expect(await run(device, ["home", "chat"], [english, french])).toEqual([])
    expect(device.opened).toEqual(["en/home", "en/chat", "fr/home", "fr/chat"])
    expect(readFileSync(join(directory, "fr", "chat.png"))).toEqual(frame("still"))
  })

  it("does not take an image that stays the same for a moment only", async () => {
    const device = fakeDevice(
      (scene) => ready(scene),
      (shot) => frame(shot < 2 ? "launch" : "at rest"),
    )
    expect(await run(device, ["home"])).toEqual([])
    expect(readFileSync(join(directory, "en", "home.png"))).toEqual(frame("at rest"))
  })

  it("waits as long as it is told to before it believes the screen is at rest", async () => {
    const launchFor = (shots: number) =>
      fakeDevice(
        (scene) => ready(scene),
        (shot) => frame(shot < shots ? "launch" : "at rest"),
      )
    const captureAfter = async (restMs: number) => {
      await captureScenes(
        launchFor(5),
        {
          scenes: [{ name: "home" }],
          locales: [english],
          outputDirectory: directory,
          timings: { restMs, intervalMs: 500 },
        },
        { runner: { run: vi.fn() }, log: () => {}, ...virtualTime() },
      )
      return readFileSync(join(directory, "en", "home.png"))
    }
    expect(await captureAfter(2000)).toEqual(frame("launch"))
    expect(await captureAfter(2500)).toEqual(frame("at rest"))
  })

  it("keeps what the app says about the screen beside the image", async () => {
    const device = fakeDevice((scene) => ({
      ...ready(scene),
      lift: { x: 0.5 },
    }))
    await run(device, ["home"])
    const report = JSON.parse(readFileSync(join(directory, "en", "home.json"), "utf8")) as object
    expect(report).toMatchObject({ scene: "home", lift: { x: 0.5 } })
  })

  it("waits for the screen to stop moving", async () => {
    const device = fakeDevice(
      (scene) => ready(scene),
      (shot) => frame(shot < 4 ? `frame ${shot}` : "at rest"),
    )
    expect(await run(device, ["home"])).toEqual([])
    expect(readFileSync(join(directory, "en", "home.png"))).toEqual(frame("at rest"))
  })

  it.each([
    ["reports a problem", (s: string) => ready(s, "en", ["No data for GET /x"]), "No data for GET"],
    ["fails", (s: string) => ({ ...ready(s), status: "failed" as const }), "could not open"],
    ["is in another language", (s: string) => ready(s, "fr"), 'in "fr", expected "en"'],
    ["still shows another scene", () => ready("other"), "not ready after 60 s, last report"],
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

  it("stops after one scene when the app says nothing", async () => {
    const device = fakeDevice(() => undefined)
    const reason = "not tried, as the app reported nothing"
    expect(await run(device, ["home", "chat"], [english, french])).toEqual([
      {
        scene: "home",
        locale: "en",
        reason: "not ready after 60 s, the app reported nothing",
      },
      { scene: "chat", locale: "en", reason },
      { scene: "home", locale: "fr", reason },
      { scene: "chat", locale: "fr", reason },
    ])
    expect(device.opened).toEqual(["en/home"])
  })

  it("leaves no image of an earlier run when the app says nothing", async () => {
    const scenes = ["home", "chat"]
    await run(
      fakeDevice((scene, locale) => ready(scene, locale)),
      scenes,
      [english, french],
    )
    expect(readdirSync(join(directory, "fr"))).toHaveLength(4)
    await run(
      fakeDevice(() => undefined),
      scenes,
      [english, french],
    )
    expect(readdirSync(join(directory, "en"))).toEqual([])
    expect(readdirSync(join(directory, "fr"))).toEqual([])
  })

  it("goes on with the other scenes when the last report could not be read", async () => {
    const device = fakeDevice((scene, _, look) => {
      if (scene === "good") return ready(scene)
      return look === 0 ? { ...ready(scene), status: "opening" } : undefined
    })
    const failures = await run(device, ["slow", "good"])
    expect(failures).toMatchObject([
      { scene: "slow", reason: expect.stringContaining("last report") },
    ])
    expect(device.opened).toEqual(["en/slow", "en/good"])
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

  it.each([
    ["turns to another language", (scene: string) => ready(scene, "fr")],
    ["opens again", (scene: string) => ({ ...ready(scene), status: "opening" as const })],
    ["shows another scene", () => ready("other")],
    ["stops reporting", () => undefined],
  ])("fails when the app %s during the capture", async (_, last) => {
    const device = fakeDevice((scene, _locale, look) => (look === 0 ? ready(scene) : last(scene)))
    const [failure] = await run(device, ["home"])
    expect(failure?.reason).toBe("the app left the scene while it was captured")
  })

  it.each([
    ["nothing", undefined],
    ["an empty file", Buffer.alloc(0)],
    ["a cut image", frame("still").subarray(0, 60)],
  ])("fails when the device writes %s", async (_, image) => {
    const device = fakeDevice(
      (scene) => ready(scene),
      () => image,
    )
    expect(await run(device, ["home"])).toHaveLength(1)
    expect(readdirSync(join(directory, "en"))).toEqual([])
  })

  it("fails when the app closes after it was ready", async () => {
    const device = fakeDevice((scene) => ready(scene))
    device.isShowingApp = async () => false
    const [failure] = await run(device, ["home"])
    expect(failure?.reason).toContain("the app closed")
    expect(readdirSync(join(directory, "en"))).toEqual([])
  })

  it("refuses two scenes that would write the same file", async () => {
    await expect(
      run(
        fakeDevice((scene) => ready(scene)),
        ["home", "Home"],
      ),
    ).rejects.toThrow("same name")
  })

  it("keeps two captures into one directory apart", async () => {
    const device = (name: string) =>
      fakeDevice(
        (scene) => ready(scene),
        () => frame(name),
      )
    await Promise.all([run(device("a"), ["a"]), run(device("b"), ["b"])])
    expect(readFileSync(join(directory, "en", "a.png"))).toEqual(frame("a"))
    expect(readFileSync(join(directory, "en", "b.png"))).toEqual(frame("b"))
  })

  it("stops at once when it is cancelled, and keeps what was not retaken", async () => {
    await run(
      fakeDevice((scene) => ready(scene)),
      ["home", "chat"],
    )
    const device = fakeDevice((scene) => ready(scene))
    device.screenshot = async () => {
      throw new CaptureCancelledError("cancelled")
    }
    await expect(run(device, ["home", "chat"])).rejects.toThrow("cancelled")
    expect(readdirSync(join(directory, "en"))).toEqual(["chat.json", "chat.png"])
  })

  it("gives up on a screen that never rests", async () => {
    const device = fakeDevice(
      (scene) => ready(scene),
      (shot) => frame(`frame ${shot}`),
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
  /** The simulators of the set, as simctl keeps them. */
  const simulatorSet = (...names: string[]) => {
    const devices = names.map((name, i) => ({ name, udid: `OLD-${i}` }))
    const answer = (line: string) => {
      const [verb, argument] = line.split(" ").slice(4)
      if (verb === "create") {
        devices.push({ name: argument!, udid: "UDID-1" })
        return "UDID-1\n"
      }
      if (verb === "delete")
        devices.splice(
          devices.findIndex(({ udid }) => udid === argument),
          1,
        )
      if (verb === "get_app_container") return directory
      return verb === "list" ? JSON.stringify({ devices: { ios: devices } }) : ""
    }
    return { devices, answer }
  }
  const commandsOf = (lines: string[]) => lines.map((line) => line.split(" ").slice(4).join(" "))

  it("works in a device set of its own and deletes the simulator", async () => {
    const set = simulatorSet()
    const { runner, lines, options: runs } = recordingRunner(set.answer)
    await withIosSimulator(
      { ...options(), statusBarTime: new Date(2027, 0, 12, 9, 41) },
      { runner },
      (device) => device.open({ name: "home", appearance: "dark" }, french),
    )
    expect(lines.every((line) => line.startsWith(`xcrun simctl --set ${directory}/devices `))).toBe(
      true,
    )
    const commands = commandsOf(lines)
    expect(commands).toContain("ui UDID-1 appearance dark")
    expect(commands).toContain(
      "launch --terminate-running-process UDID-1 com.example.app -scene home -AppleLanguages (fr-FR) -AppleLocale fr_FR",
    )
    expect(commands.find((command) => command.startsWith("status_bar"))).toMatch(
      /--time 2027-01-12T09:41:00\.000[+-]\d\d:\d\d /,
    )
    expect(commands.slice(-2)).toEqual(["shutdown UDID-1", "delete UDID-1"])
    expect(set.devices).toEqual([])
    expect(runs.every((command) => (command?.isolatedTimeoutMs ?? 0) > 0)).toBe(true)
  })

  it("shows 9:41 when simctl refuses the date", async () => {
    const { answer } = simulatorSet()
    const { runner, lines } = recordingRunner((line) =>
      line.includes("--time 2027") ? 1 : answer(line),
    )
    const log = vi.fn()
    await withIosSimulator(
      { ...options(), statusBarTime: new Date(2027, 0, 12, 9, 41) },
      { runner, log },
      async () => undefined,
    )
    expect(commandsOf(lines).some((line) => line.includes("--time 9:41 "))).toBe(true)
    expect(log).toHaveBeenCalledWith(expect.stringContaining("refused the date"))
  })

  it("restarts an iPad with full screen apps before it installs the app", async () => {
    const { runner, lines } = recordingRunner(simulatorSet().answer)
    await withIosSimulator(
      { ...options(), fullScreenApps: true },
      { runner },
      async () => undefined,
    )
    const commands = commandsOf(lines)
    expect(commands.filter((line) => line.startsWith("spawn"))).toEqual([
      "spawn UDID-1 defaults write com.apple.springboard SBChamoisWindowingEnabled -bool false",
      "spawn UDID-1 defaults write com.apple.springboard SBMedusaMultitaskingEnabled -bool false",
    ])
    const verbs = commands.map((line) => line.split(" ")[0])
    expect(verbs.slice(verbs.indexOf("boot"), verbs.indexOf("install") + 1)).toEqual(
      "boot bootstatus spawn spawn shutdown boot bootstatus status_bar install".split(" "),
    )
  })

  it("deletes the simulator when something fails, even if it cannot shut down", async () => {
    const set = simulatorSet()
    const { runner } = recordingRunner((line) =>
      line.includes(" install ") || line.includes(" shutdown ") ? 1 : set.answer(line),
    )
    await expect(withIosSimulator(options(), { runner }, vi.fn())).rejects.toThrow("install")
    expect(set.devices).toEqual([])
  })

  it("deletes a simulator whose creation did not answer", async () => {
    const set = simulatorSet()
    const { runner } = recordingRunner((line) => {
      const answer = set.answer(line)
      return line.includes(" create ") ? 1 : answer
    })
    await expect(withIosSimulator(options(), { runner }, vi.fn())).rejects.toThrow("create")
    expect(set.devices).toEqual([])
  })

  it("says so when it leaves a simulator behind, with what failed before", async () => {
    const set = simulatorSet()
    const { runner } = recordingRunner((line) =>
      line.includes(" delete ") || line.includes(" install ") ? 1 : set.answer(line),
    )
    await expect(withIosSimulator(options(), { runner }, vi.fn())).rejects.toThrow(
      /install.*delete.*1 cleanup failed/,
    )
  })

  it("deletes what a killed capture left, and nothing else", async () => {
    const set = simulatorSet("store-capture", "Someone's iPhone")
    const { runner } = recordingRunner(set.answer)
    await withIosSimulator(options(), { runner }, async () => {
      expect(set.devices.map(({ udid }) => udid)).toEqual(["OLD-1", "UDID-1"])
    })
    expect(set.devices.map(({ udid }) => udid)).toEqual(["OLD-1"])
  })

  it("leaves the simulator of a capture that is running alone", async () => {
    const set = simulatorSet()
    const { runner } = recordingRunner(set.answer)
    await withIosSimulator(options(), { runner }, async () => {
      await expect(withIosSimulator(options(), { runner }, vi.fn())).rejects.toThrow(
        "another capture holds",
      )
      expect(set.devices).toHaveLength(1)
    })
    writeFileSync(`${options().deviceSet}.lock`, "999999999")
    await withIosSimulator(options(), { runner }, async () => undefined)
  })

  it("deletes the simulator when the capture is cancelled, whatever it waits for", async () => {
    const set = simulatorSet()
    const { runner } = recordingRunner(set.answer)
    const listeners = process.listenerCount("SIGTERM")
    await expect(
      withIosSimulator(options(), { runner }, () => {
        process.emit("SIGTERM", "SIGTERM")
        return new Promise<void>(() => {})
      }),
    ).rejects.toThrow("cancelled by SIGTERM")
    expect(set.devices).toEqual([])
    expect(process.listenerCount("SIGTERM")).toBe(listeners)
  })

  it("waits for a simulator that is being created before it deletes it", async () => {
    const set = simulatorSet()
    let create = () => {}
    const { runner: answering } = recordingRunner(set.answer)
    const runner: CommandRunner = {
      run: async (command, args, runOptions) => {
        if (args.includes("create")) {
          process.emit("SIGTERM", "SIGTERM")
          await new Promise<void>((resolve) => (create = resolve))
        }
        return answering.run(command, args, runOptions)
      },
    }
    const capture = withIosSimulator(options(), { runner }, vi.fn())
    const settled = vi.fn()
    capture.catch(settled)
    await vi.waitFor(() => expect(create.length).toBe(1))
    expect(settled).not.toHaveBeenCalled()
    expect(existsSync(`${options().deviceSet}.lock`)).toBe(true)
    create()
    await expect(capture).rejects.toThrow("cancelled by SIGTERM")
    expect(set.devices).toEqual([])
    expect(existsSync(`${options().deviceSet}.lock`)).toBe(false)
  })

  it("creates nothing once it is cancelled", async () => {
    const set = simulatorSet()
    const { runner, lines } = recordingRunner((line) => {
      if (line.includes(" list ")) process.emit("SIGTERM", "SIGTERM")
      return set.answer(line)
    })
    await expect(withIosSimulator(options(), { runner }, vi.fn())).rejects.toThrow("cancelled")
    expect(lines.some((line) => line.includes(" create "))).toBe(false)
  })

  it("knows when the app closed", async () => {
    const set = simulatorSet()
    let pid = process.pid
    const { runner, lines } = recordingRunner((line) =>
      line.includes(" launch ") ? `com.example.app: ${pid}\n` : set.answer(line),
    )
    const sleep = async (ms: number) => void lines.push(`x x x x sleep ${ms}`)
    await withIosSimulator(options(), { runner, sleep }, async (device) => {
      await device.open({ name: "home" }, english)
      expect(await device.isShowingApp()).toBe(true)
      pid = 999_999_999
      await device.open({ name: "home" }, english)
      expect(await device.isShowingApp()).toBe(false)
      await device.open({ name: "home" }, english)
    })
    // Only the app that still ran has to be stopped, and iOS gets time to go home.
    const verbs = commandsOf(lines).map((line) => line.split(" ")[0])
    expect(verbs.filter((verb) => verb === "terminate")).toHaveLength(1)
    expect(verbs.slice(verbs.indexOf("terminate"), verbs.indexOf("sleep") + 1)).toEqual([
      "terminate",
      "sleep",
    ])
  })

  it("is no success when it is cancelled during the cleanup", async () => {
    const set = simulatorSet()
    const { runner } = recordingRunner((line) => {
      if (line.includes(" shutdown ")) process.emit("SIGINT", "SIGINT")
      return set.answer(line)
    })
    await expect(withIosSimulator(options(), { runner }, async () => "done")).rejects.toThrow(
      "cancelled by SIGINT",
    )
    expect(set.devices).toEqual([])
  })

  it.each([
    ['{"version":1,"angleValid":true,"angleDegrees":180}', undefined],
    ['{"version":1,"angleValid":true,"angleDegrees":0}', "its hinge is at 0 degrees"],
    ["", "its hinge is at no known degrees"],
  ])("unfolds the device and checks its hinge: %s", async (reading, problem) => {
    const set = simulatorSet()
    const { runner, lines } = recordingRunner((line) =>
      line.endsWith(" hinge 0") ? reading : line.includes(" clang ") ? "" : set.answer(line),
    )
    const unfold = withIosSimulator(
      { ...options(), foldHelperSource: "/Fold.m" },
      { ...virtualTime(), runner },
      async () => "done",
    )
    await (problem ? expect(unfold).rejects.toThrow(problem) : expect(unfold).resolves.toBe("done"))
    expect(commandsOf(lines)).toContain(`spawn UDID-1 ${directory}/devices.fold-helper set open`)
  })

  it("captures the display it is given", async () => {
    const { runner, lines } = recordingRunner(simulatorSet().answer)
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
  const answers = (line: string) =>
    line.includes("boot_completed") ? "1\n" : line.endsWith("emu avd name") ? "store\r\nOK" : ""
  const deps = (runner: CommandRunner, emulator: ReturnType<typeof fakeEmulator>) => ({
    ...virtualTime(),
    runner,
    startEmulator: () => emulator,
    portInUse: nobody,
    lockDirectory: directory,
  })

  it("waits for the boot, opens a scene and stops its own emulator and adb server", async () => {
    let looks = 0
    const { runner, lines } = recordingRunner((line) =>
      line.includes("boot_completed") && looks++ < 2 ? 1 : answers(line),
    )
    const emulator = fakeEmulator()
    await withAndroidEmulator(options, deps(runner, emulator), async (device) => {
      await device.setScreen({ width: 1440, height: 2560, density: 560 })
      await device.open({ name: "today's" }, french)
    })
    expect(lines).toContain("adb -P 5099 -s emulator-5590 shell wm size 1440x2560")
    expect(lines).toContain(
      "adb -P 5099 -s emulator-5590 shell cmd locale set-app-locales com.example.app --locales fr-FR",
    )
    expect(lines.some((line) => line.includes(`'example:///open?scene=today'\\''s'`))).toBe(true)
    expect(emulator.stop.mock.calls).toEqual([["SIGTERM"]])
    expect(lines.at(-1)).toBe("adb -P 5099 kill-server")
  })

  it.each([5099, 5590])("leaves the program on it alone when port %i is taken", async (taken) => {
    const { runner, lines } = recordingRunner(answers)
    const startEmulator = vi.fn()
    await expect(
      withAndroidEmulator(
        options,
        {
          ...deps(runner, fakeEmulator()),
          startEmulator,
          portInUse: async (port) => port === taken,
        },
        vi.fn(),
      ),
    ).rejects.toThrow(`port ${taken} is taken`)
    expect(startEmulator).not.toHaveBeenCalled()
    // The server port was free and held: at most its own server is there.
    expect(lines.filter((line) => line !== "adb -P 5099 kill-server")).toEqual([])
    expect(lines).toHaveLength(taken === 5099 ? 0 : 1)
  })

  it("runs nothing beside a capture that holds the same ports", async () => {
    const { runner } = recordingRunner(answers)
    const second = recordingRunner(answers)
    await withAndroidEmulator(options, deps(runner, fakeEmulator()), async () => {
      await expect(
        withAndroidEmulator(options, deps(second.runner, fakeEmulator()), vi.fn()),
      ).rejects.toThrow("another capture holds")
    })
    expect(second.lines).toEqual([])
    expect(readdirSync(directory)).toEqual([])
  })

  it("stops what a killed capture left on its ports, and only that", async () => {
    const leave = (...ports: number[]) =>
      ports.forEach((port) =>
        writeFileSync(join(directory, `store-capture-port-${port}.lock`), "999999999"),
      )
    leave(5099, 5590)
    const busy = new Set([5099, 5590])
    const { runner } = recordingRunner((line) => {
      if (line.endsWith("emu kill")) busy.delete(5590)
      if (line.endsWith("kill-server")) busy.delete(5099)
      return answers(line)
    })
    const portInUse = async (port: number) => busy.has(port)
    await withAndroidEmulator(
      options,
      { ...deps(runner, fakeEmulator()), portInUse },
      async () => undefined,
    )

    expect(readdirSync(directory)).toEqual([])

    leave(5590)
    const other = recordingRunner((line) => (line.endsWith("avd name") ? "someone\r\nOK" : ""))
    await expect(
      withAndroidEmulator(
        options,
        {
          ...deps(other.runner, fakeEmulator()),
          portInUse: async (port) => port === 5590,
        },
        vi.fn(),
      ),
    ).rejects.toThrow("port 5590 is taken")
    expect(other.lines.some((line) => line.endsWith("emu kill"))).toBe(false)

    const unrelated = recordingRunner(answers)
    await expect(
      withAndroidEmulator(
        options,
        {
          ...deps(unrelated.runner, fakeEmulator()),
          portInUse: async (port) => port === 5099,
        },
        vi.fn(),
      ),
    ).rejects.toThrow("port 5099 is taken")
    expect(unrelated.lines).toEqual([])
  })

  it("remembers the adb server it could not stop", async () => {
    const { runner } = recordingRunner((line) => (line.endsWith("kill-server") ? 1 : answers(line)))
    await expect(
      withAndroidEmulator(options, deps(runner, fakeEmulator()), async () => "done"),
    ).rejects.toThrow("1 cleanup failed")
    expect(readdirSync(directory)).toEqual(["store-capture-port-5099.lock"])
  })

  it("leaves the other scenes alone when it is cancelled while it waits", async () => {
    const { runner } = recordingRunner((line) => {
      if (line.includes("logcat -d")) process.emit("SIGTERM", "SIGTERM")
      return answers(line)
    })
    const kept = join(directory, "shots", "en", "chat.png")
    mkdirSync(join(directory, "shots", "en"), { recursive: true })
    writeFileSync(kept, "kept")
    let capture: Promise<unknown> | undefined
    const captureDeps = deps(runner, fakeEmulator())
    await expect(
      withAndroidEmulator(options, captureDeps, (device) => {
        capture = captureScenes(
          device,
          {
            scenes: [{ name: "home" }, { name: "chat" }],
            locales: [english],
            outputDirectory: join(directory, "shots"),
          },
          { ...captureDeps, log: () => {} },
        )
        return capture
      }),
    ).rejects.toThrow("cancelled by SIGTERM")
    await expect(capture).rejects.toThrow(CaptureCancelledError)
    expect(readFileSync(kept, "utf8")).toBe("kept")
  })

  it("checks that the app has the screen, and looks for no other device", async () => {
    let focus = "com.example.app/com.example.app.MainActivity}"
    const { runner, options: runs } = recordingRunner((line) =>
      line.endsWith("dumpsys window") ? `  mCurrentFocus=Window{1a u0 ${focus}\n` : answers(line),
    )
    await withAndroidEmulator(
      {
        ...options,
        env: { ANDROID_ADB_SERVER_ADDRESS: "elsewhere", ADBHOST: "elsewhere" },
      },
      deps(runner, fakeEmulator()),
      async (device) => {
        expect(await device.isShowingApp()).toBe(true)
        focus = "com.android.launcher/.Launcher}"
        expect(await device.isShowingApp()).toBe(false)
      },
    )
    for (const command of runs) {
      expect(command?.env).toMatchObject({
        ADB_USB: "0",
        ADB_MDNS: "0",
        ADB_EMU: "0",
      })
      expect(command?.env).not.toHaveProperty("ANDROID_ADB_SERVER_ADDRESS")
      expect(command?.env).not.toHaveProperty("ADBHOST")
    }
  })

  it("sends nothing to an emulator that took the place of its own", async () => {
    const emulator = fakeEmulator()
    const { runner, lines } = recordingRunner((line) => {
      if (line.includes("boot_completed")) emulator.stop("SIGTERM")
      return answers(line)
    })
    await expect(withAndroidEmulator(options, deps(runner, emulator), vi.fn())).rejects.toThrow(
      "the emulator stopped",
    )
    expect(lines.some((line) => /settings|install/.test(line))).toBe(false)

    const other = recordingRunner((line) =>
      line.endsWith("emu avd name") ? "someone\r\nOK" : answers(line),
    )
    await expect(
      withAndroidEmulator(options, deps(other.runner, fakeEmulator()), vi.fn()),
    ).rejects.toThrow("is not the emulator of this capture")
    expect(other.lines.some((line) => /settings|install/.test(line))).toBe(false)
  })

  it("does not wait for an emulator without adb", async () => {
    const { runner } = recordingRunner((line) => (line.endsWith("start-server") ? 1 : ""))
    const startEmulator = vi.fn()
    await expect(
      withAndroidEmulator(options, { ...deps(runner, fakeEmulator()), startEmulator }, vi.fn()),
    ).rejects.toThrow("start-server")
    expect(startEmulator).not.toHaveBeenCalled()
  })

  it("stops an emulator that never starts, by force when it must", async () => {
    const emulator = fakeEmulator(["SIGKILL"])
    const { runner } = recordingRunner((line) => (line.includes("boot_completed") ? 1 : ""))
    await expect(withAndroidEmulator(options, deps(runner, emulator), vi.fn())).rejects.toThrow(
      "did not start in time",
    )
    expect(emulator.stop.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]])
  })
})
