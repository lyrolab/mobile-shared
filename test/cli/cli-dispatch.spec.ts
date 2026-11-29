import { describe, expect, it, vi } from "vitest"

import { CLI_HELP_TEXT, runCli, type CommandRunner } from "../../src/cli/index.js"

describe("runCli dispatch", () => {
  it("prints help text on --help and no args", async () => {
    const logs: string[] = []
    expect(await runCli([], { log: (m) => logs.push(m) })).toBe(0)
    expect(logs[0]).toBe(CLI_HELP_TEXT)
  })

  it("prints package version on --version", async () => {
    const logs: string[] = []
    expect(await runCli(["--version"], { log: (m) => logs.push(m) })).toBe(0)
    expect(logs[0]).toBeTruthy()
  })

  it("prints bundled fastlane helper path on fastlane path", async () => {
    const logs: string[] = []
    expect(await runCli(["fastlane", "path"], { log: (m) => logs.push(m) })).toBe(0)
    expect(logs[0]).toMatch(/fastlane\/lib\/mobile_shared\.rb$/)
  })

  it("supports ota publish --dry-run via CLI flags", async () => {
    const logs: string[] = []
    const runner: CommandRunner = {
      run: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
    }

    const code = await runCli(
      [
        "ota",
        "publish",
        "--branch",
        "preview",
        "--channel",
        "preview",
        "--env",
        "APP_VARIANT=preview",
        "--dry-run",
      ],
      {
        runner,
        processEnv: { XPREM_TOKEN: "token" },
        log: (m) => logs.push(m),
      },
    )

    expect(code).toBe(0)
    expect(logs.some((line) => line.includes("eoas@3.2.8 publish"))).toBe(true)
  })

  it("throws on unknown subcommands", async () => {
    await expect(runCli(["unknown", "cmd"])).rejects.toThrow(/Unknown command/i)
  })

  it("accepts --profile as an alias for --channel on release build", async () => {
    await expect(
      runCli([
        "release",
        "build",
        "--profile",
        "preview",
        "--platform",
        "ios",
        "--cwd",
        "/nonexistent",
      ]),
    ).rejects.toThrow(/Mobile release config not found/i)
  })
})
