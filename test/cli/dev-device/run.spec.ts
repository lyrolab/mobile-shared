import type { ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import {
  runCli,
  runDevDevice,
  type CommandRunner,
  type DevDeviceOptions,
  type RunCommandOptions,
  type RunCommandResult,
} from "../../../src/cli/index.js"

const SERVICE = "https://devices.example.com"
const LEASE = "0123456789abcdef0123456789abcdef"
const HASH = "abcdef0123456789"
const idle = { running: 0, reserved: 0, maxRunning: 1, warm: 0 }
const full = { ...idle, running: 1 }

type Handler = (
  args: string[],
  options: RunCommandOptions,
) => Partial<RunCommandResult> | Promise<Partial<RunCommandResult>> | undefined

class FakeProcess extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false
  kill() {
    if (this.killed) return true
    this.killed = true
    this.end(null, "SIGTERM")
    return true
  }
  end(code: number | null, signal: string | null = null) {
    queueMicrotask(() => {
      this.emit("exit", code, signal)
      this.emit("close", code, signal)
    })
  }
}

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dev-device-")))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const artifact = join(root, "client.apk")
  writeFileSync(artifact, "apk")
  const world = {
    root,
    artifact,
    config: {
      slug: "example",
      appId: { ios: "com.example.ios", android: "com.example.android" },
      env: { APP_VARIANT: "development" },
    } as Record<string, unknown>,
    ios: idle,
    android: idle,
    served: new Set<string>(),
    statusReads: 0,
    handlers: {} as Record<string, Handler>,
    commands: [] as string[],
    commandOptions: [] as RunCommandOptions[],
    processes: [] as { line: string; process: FakeProcess; env?: NodeJS.ProcessEnv }[],
    logs: [] as string[],
    signals: new EventEmitter(),
    tunnelOutput: undefined as string | undefined,
  }

  const runner: CommandRunner = {
    async run(command, args, options = {}) {
      options.signal?.throwIfAborted()
      world.commands.push([command, ...args].join(" "))
      world.commandOptions.push(options)
      const handler = world.handlers[`${command} ${args[0]}`] ?? defaults[`${command} ${args[0]}`]
      return { exitCode: 0, stdout: "", stderr: "", ...(await handler?.(args, options)) }
    },
  }
  const defaults: Record<string, Handler> = {
    "git rev-parse": (args) => ({
      stdout: args.includes("--show-toplevel")
        ? `${root}\n`
        : args.includes("--abbrev-ref")
          ? "feat/x\n"
          : "c0ffee\n",
    }),
    "git ls-remote": () => ({ stdout: "c0ffee\trefs/heads/feat/x\n" }),
    "expo-updates fingerprint:generate": () => ({ stdout: JSON.stringify({ hash: HASH }) }),
    "gh run": (args) => ({
      stdout: args[1] === "list" ? JSON.stringify([{ databaseId: 7, createdAt: "9999" }]) : "",
    }),
    "agent-device session": (args) => ({
      stdout: JSON.stringify({
        data: {
          sessions: world.commands.some((line) => line.startsWith("agent-device install"))
            ? [{ name: `client.${LEASE}:${args.at(-1)}` }]
            : [],
        },
      }),
    }),
    "tar -xzf": (args) => {
      mkdirSync(join(args.at(-1) ?? "", "Example.app"))
      return undefined
    },
  }

  const fetchUrl = (async (input: string, init?: RequestInit) => {
    if (input === `${SERVICE}/v1/status`) {
      world.statusReads += 1
      return Response.json({
        daemon: { health: "running" },
        queueDepth: 0,
        capacity: {
          ios: world.ios,
          android: world.android,
          global: { ...idle, maxRunning: 4 },
        },
      })
    }
    if (input.endsWith("/status")) return new Response("packager-status:running")
    if (!world.served.has(input)) return new Response("", { status: 404 })
    return new Response(init?.method === "HEAD" ? null : "client")
  }) as typeof fetch

  const run = (options: DevDeviceOptions = {}) => {
    writeFileSync(join(root, "dev-device.config.json"), JSON.stringify(world.config))
    return runDevDevice(
      { cwd: root, platform: "android", artifact, ...options },
      {
        runner,
        fetchUrl,
        signals: world.signals,
        sleep: async () => {},
        log: (message) => world.logs.push(message),
        processEnv: {
          SIMLOCK_URL: SERVICE,
          SIMLOCK_TOKEN: "secret",
          XDG_CACHE_HOME: join(root, "cache"),
        },
        spawnProcess: (command, args, spawnOptions) => {
          const process = new FakeProcess()
          world.processes.push({
            line: [command, ...args].join(" "),
            process,
            env: spawnOptions.env,
          })
          if (command === "simlock") {
            const ports = args.flatMap((arg, index) =>
              args[index - 1] === "reverse" ? [`reverse device:${arg} -> localhost:${arg}`] : [],
            )
            process.stdout.write(world.tunnelOutput ?? ports.join("\n"))
            if (world.tunnelOutput) setImmediate(() => process.end(1))
          }
          return process as unknown as ChildProcess
        },
      },
    )
  }
  const opened = () => vi.waitFor(() => expect(world.logs.join("\n")).toContain("Session: "))
  const count = (prefix: string) => world.commands.filter((line) => line.startsWith(prefix)).length
  return { world, run, opened, count }
}

type World = ReturnType<typeof setup>["world"]

let env: ReturnType<typeof setup>
beforeEach(() => {
  env = setup()
})

describe("a session", () => {
  it("leases once, tunnels Metro, and opens the app", async () => {
    const { world, run, opened, count } = env
    const session = run({ device: "Pixel 9", os: "36" })
    await opened()

    expect(count("agent-device install")).toBe(1)
    const install = world.commands.find((line) => line.startsWith("agent-device install"))
    expect(install).toMatch(
      /install com\.example\.android \S+client\.apk --platform android --device Pixel 9 --os 36 --session example-[0-9a-f]{8}-android$/,
    )
    const [metro, tunnel] = world.processes
    const port = /--port (\d+)/.exec(metro?.line ?? "")?.[1]
    expect(metro?.env).toMatchObject({ APP_VARIANT: "development" })
    expect(tunnel?.line).toBe(`simlock tunnel reverse ${port} --lease ${LEASE} --url ${SERVICE}`)
    expect(world.commands.at(-1)).toContain(
      `--launch-url exp+example://expo-development-client/?url=http%3A%2F%2Flocalhost%3A${port}`,
    )

    world.signals.emit("SIGINT")
    await session
    expect(world.processes.every(({ process }) => process.killed)).toBe(true)
  })

  it.each([
    ["Ctrl-C", (world: World) => world.signals.emit("SIGINT")],
    ["SIGTERM", (world: World) => world.signals.emit("SIGTERM")],
    ["a closed terminal", (world: World) => world.signals.emit("SIGHUP")],
    ["a clean Metro exit", (world: World) => world.processes[0]?.process.end(0)],
  ])("releases the device after %s", async (_name, end) => {
    const { world, run, opened, count } = env
    const session = run()
    await opened()
    expect(count("agent-device disconnect")).toBe(0)
    end(world)
    await session
    expect(count("agent-device close")).toBe(1)
    expect(count("agent-device disconnect")).toBe(1)
  })

  it("finishes the release when a second signal arrives", async () => {
    const { world, run, opened, count } = env
    world.handlers["agent-device close"] = () => {
      expect(world.signals.emit("SIGINT")).toBe(true)
      return undefined
    }
    const session = run()
    await opened()
    world.signals.emit("SIGINT")
    await session
    expect(count("agent-device disconnect")).toBe(1)
    expect(world.signals.listenerCount("SIGINT")).toBe(0)
  })

  it("isolates both release steps from the terminal, with a time limit", async () => {
    const { world, run, opened } = env
    const session = run()
    await opened()
    world.signals.emit("SIGINT")
    await session
    const isolated = world.commands.filter(
      (_line, index) => world.commandOptions[index]?.isolatedTimeoutMs !== undefined,
    )
    expect(isolated.map((line) => line.split(" ")[1])).toEqual(["close", "disconnect"])
  })

  it("fails with the command to run when the release fails after Ctrl-C", async () => {
    const { world, run, opened } = env
    world.handlers["agent-device disconnect"] = () => ({ exitCode: 1, stderr: "unreachable" })
    const session = run()
    const failure = expect(session).rejects.toThrow(
      /disconnect: unreachable\n.*mobile-shared dev-device --release --platform android$/,
    )
    await opened()
    world.signals.emit("SIGINT")
    await failure
  })

  it("keeps the first error and logs the command to run when the release fails too", async () => {
    const { world, run } = env
    world.tunnelOutput = "TUNNEL_PORT_IN_USE"
    world.handlers["agent-device disconnect"] = () => ({ exitCode: 1, stderr: "unreachable" })
    await expect(run()).rejects.toThrow("Another lease already tunnels one of the ports")
    expect(world.logs.at(-1)).toContain("mobile-shared dev-device --release --platform android")
  })

  it("runs on iOS by default", async () => {
    const { world, run, opened } = env
    const archive = join(world.root, "client.tar.gz")
    writeFileSync(archive, "tar")
    const session = run({ platform: undefined, artifact: archive })
    await opened()
    expect(world.commands.join("\n")).toMatch(
      /install com\.example\.ios \S+Example\.app --platform ios --session example-[0-9a-f]{8}-ios/,
    )
    expect(world.commands.join("\n")).not.toContain("--platform android")
    world.signals.emit("SIGTERM")
    await session
  })

  it("points the app at the local backend and tunnels it", async () => {
    const { world, run, opened } = env
    world.config.backend = {
      runtimeFile: "runtime.json",
      portPath: "port",
      env: { EXPO_PUBLIC_API_URL: "http://localhost:{apiPort}" },
      sharedPorts: [4100],
    }
    writeFileSync(join(world.root, "runtime.json"), `{"port":3000}`)
    const session = run()
    await opened()
    expect(world.processes[0]?.env?.EXPO_PUBLIC_API_URL).toBe("http://localhost:3000")
    expect(world.processes[1]?.line).toMatch(/reverse \d+ reverse 3000 reverse 4100 --lease/)
    world.signals.emit("SIGINT")
    await session
  })
})

describe("saturation", () => {
  it("refuses before any fingerprint, build, Metro or lease", async () => {
    const { world, run } = env
    world.android = full
    await expect(run({ artifact: undefined })).rejects.toThrow(
      "The lease service is saturated: all 1 android device(s) are in use",
    )
    expect(world.commands.filter((line) => !/^git|session list/.test(line))).toEqual([])
    expect(world.processes).toEqual([])
  })

  it("refuses when the host fills up before the lease request", async () => {
    const { world, run, count } = env
    world.handlers["expo-updates fingerprint:generate"] = () => {
      world.android = full
      return { stdout: JSON.stringify({ hash: HASH }) }
    }
    world.served.add(`${SERVICE}/dev-clients/android-${HASH}.apk`)
    await expect(run({ artifact: undefined })).rejects.toThrow("saturated")
    expect(world.statusReads).toBe(2)
    expect(count("agent-device install")).toBe(0)
    expect(world.processes.every(({ process }) => process.killed)).toBe(true)
  })

  it("accepts a full host when this checkout already holds the device", async () => {
    const { world, run, opened } = env
    world.android = full
    world.handlers["agent-device session"] = (args) => ({
      stdout: JSON.stringify({ data: { sessions: [{ name: `c.${LEASE}:${args.at(-1)}` }] } }),
    })
    const session = run()
    await opened()
    world.signals.emit("SIGINT")
    await session
  })
})

describe("failures", () => {
  it("does not retry a refused lease, and stops everything", async () => {
    const { world, run, count } = env
    world.handlers["agent-device install"] = () => ({
      exitCode: 1,
      stderr: "timed out waiting for a device; nothing was leased",
    })
    await expect(run()).rejects.toThrow("timed out waiting for a device; nothing was leased")
    expect(count("agent-device install")).toBe(1)
    expect(count("agent-device disconnect")).toBe(1)
    expect(world.processes.every(({ process }) => process.killed)).toBe(true)
  })

  it("waits for a slow lease without a deadline, and drops it when interrupted", async () => {
    const { world, run, count } = env
    let gone = false
    world.handlers["agent-device install"] = (_args, { signal }) =>
      new Promise((_done, fail) => {
        signal?.addEventListener("abort", () => {
          setImmediate(() => {
            gone = true
            fail(new Error("aborted"))
          })
        })
      })
    world.handlers["agent-device disconnect"] = () => {
      expect(gone).toBe(true)
      return undefined
    }
    const session = run()
    await vi.waitFor(() => expect(count("agent-device install")).toBe(1))
    world.signals.emit("SIGINT")
    await session
    expect(count("agent-device disconnect")).toBe(1)
  })

  it("releases the device when the tunnel cannot open", async () => {
    const { world, run, count } = env
    world.tunnelOutput = "TUNNEL_PORT_IN_USE"
    await expect(run()).rejects.toThrow("Another lease already tunnels one of the ports")
    expect(count("agent-device disconnect")).toBe(1)
  })

  it("fails and releases when the tunnel or Metro dies later", async () => {
    for (const index of [0, 1]) {
      const { world, run, opened, count } = setup()
      const session = run()
      const failure = expect(session).rejects.toThrow(
        index === 0 ? "Metro stopped (code 1)" : "simlock tunnel stopped",
      )
      await opened()
      world.processes[index]?.process.end(1)
      await failure
      expect(count("agent-device disconnect")).toBe(1)
    }
  })

  it("names a Metro that exits while starting, and leases nothing", async () => {
    const { world, run, count } = env
    world.handlers["agent-device connect"] = () => {
      world.processes[0]?.process.end(1)
      return new Promise((done) => {
        setImmediate(() => done({}))
      })
    }
    await expect(run()).rejects.toThrow("Metro exited while starting (code 1)")
    expect(count("agent-device install")).toBe(0)
  })
})

describe("the development client", () => {
  const url = `${SERVICE}/dev-clients/android-${HASH}.apk`
  const build = { workflow: "dev-client.yaml", sourcePaths: ["mobile"] }

  it("downloads a served client into the cache", async () => {
    const { world, run, opened, count } = env
    world.served.add(url)
    const session = run({ artifact: undefined })
    await opened()
    expect(count("gh")).toBe(0)
    expect(
      existsSync(join(world.root, `cache/mobile-shared/example/dev-client/android-${HASH}.apk`)),
    ).toBe(true)
    world.signals.emit("SIGINT")
    await session
  })

  it("builds a missing client from the pushed branch", async () => {
    const { world, run, opened } = env
    world.config.build = { ...build, pushCommand: ["scripts/push.sh", "--"] }
    world.handlers["git ls-remote"] = () => ({ stdout: "" })
    world.handlers["gh workflow"] = () => {
      world.served.add(url)
      return undefined
    }
    const session = run({ artifact: undefined })
    await opened()
    expect(world.commands).toContain("scripts/push.sh -- origin HEAD:feat/x")
    expect(world.commands).toContain(
      `gh workflow run dev-client.yaml --ref feat/x -f platform=android -f fingerprint=${HASH}`,
    )
    expect(world.commands).toContain("gh run watch 7 --exit-status")
    world.signals.emit("SIGINT")
    await session
  })

  it.each([
    ["no build is configured", undefined, {}, "Pass --artifact"],
    [
      "the sources are not committed",
      build,
      { "git status": () => ({ stdout: " M mobile/app.ts\n" }) },
      "Commit these changes first:\n M mobile/app.ts",
    ],
    [
      "the build fails",
      build,
      { "gh workflow": () => ({ exitCode: 1, stderr: "no such workflow" }) },
      "no such workflow",
    ],
  ])("stops when %s", async (_name, buildConfig, handlers, message) => {
    const { world, run, count } = env
    world.config.build = buildConfig
    world.handlers = handlers
    await expect(run({ artifact: undefined })).rejects.toThrow(message)
    expect(world.processes).toEqual([])
    expect(count("agent-device")).toBe(0)
  })
})

describe("--release", () => {
  it("releases both platforms on a full host without reading its status", async () => {
    const { world, run, count } = env
    world.android = full
    world.handlers["agent-device close"] = () => ({ exitCode: 1, stderr: "SESSION_NOT_FOUND" })
    await run({ release: true, platform: undefined })
    expect(count("agent-device disconnect")).toBe(2)
    expect(world.statusReads).toBe(0)
  })

  it("reports a session it cannot release", async () => {
    const { world, run } = env
    world.handlers["agent-device disconnect"] = () => ({ exitCode: 1, stderr: "unreachable" })
    await expect(run({ release: true })).rejects.toThrow(
      /example-[0-9a-f]{8}-android: disconnect: unreachable/,
    )
  })
})

it("accepts one platform only on the command line", async () => {
  await expect(runCli(["dev-device", "--platform", "both"])).rejects.toThrow(
    `Invalid --platform "both". Expected one platform`,
  )
})
