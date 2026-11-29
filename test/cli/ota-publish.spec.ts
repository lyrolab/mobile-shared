import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  EOAS_PACKAGE_SPEC,
  runOtaPublish,
  XPREM_UPDATE_METADATA_FILE,
  type CommandRunner,
} from "../../src/cli/index.js"

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe("runOtaPublish", () => {
  it("rejects dirty git working tree unless allowDirty is true", async () => {
    const runner: CommandRunner = {
      run: vi.fn(async () => ({ exitCode: 0, stdout: " M app.config.ts\n", stderr: "" })),
    }

    await expect(
      runOtaPublish(
        { branch: "production" },
        { runner, processEnv: { XPREM_TOKEN: "secret-token" } },
      ),
    ).rejects.toThrow(/working tree is dirty/i)
  })

  it("fails upfront if XPREM_TOKEN / EOO_TOKEN is missing", async () => {
    const runner: CommandRunner = {
      run: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
    }

    await expect(
      runOtaPublish({ branch: "production" }, { runner, processEnv: {} }),
    ).rejects.toThrow(/XPREM_TOKEN/i)
    expect(runner.run).not.toHaveBeenCalled()
  })

  it("fails upfront if --sentry is enabled without SENTRY_AUTH_TOKEN", async () => {
    const runner: CommandRunner = {
      run: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
    }

    await expect(
      runOtaPublish(
        { branch: "production", sentryEnabled: true },
        { runner, processEnv: { XPREM_TOKEN: "secret-token" } },
      ),
    ).rejects.toThrow(/SENTRY_AUTH_TOKEN/i)
    expect(runner.run).not.toHaveBeenCalled()
  })

  it("runs pinned eoas@3.2.8 publish, uploads Sentry sourcemaps, and writes GITHUB_STEP_SUMMARY", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mobile-shared-ota-"))
    tempDirs.push(cwd)
    const summaryFile = join(cwd, "step-summary.md")

    const calls: Array<{ cmd: string; args: string[]; env?: NodeJS.ProcessEnv }> = []
    const runner: CommandRunner = {
      run: vi.fn(async (cmd, args, opts) => {
        calls.push({ cmd, args, env: opts?.env })
        if (cmd === "git") {
          return { exitCode: 0, stdout: "", stderr: "" }
        }
        if (cmd === "pnpm" && args[0] === "dlx") {
          await mkdir(join(cwd, "dist"), { recursive: true })
          await writeFile(
            join(cwd, "dist", XPREM_UPDATE_METADATA_FILE),
            JSON.stringify([
              {
                id: "22222222-2222-2222-2222-222222222222",
                platform: "ios",
                runtimeVersion: "fp-1",
                branch: "production",
                group: "grp-1",
              },
            ]),
            "utf8",
          )
          return {
            exitCode: 0,
            stdout: "📊 ios: 4/10 files uploaded, 6 deduplicated (already on the server)\n",
            stderr: "",
          }
        }
        return { exitCode: 0, stdout: "uploaded", stderr: "" }
      }),
    }

    const result = await runOtaPublish(
      {
        cwd,
        branch: "production",
        channel: "production",
        rolloutPercentage: 50,
        env: { APP_VARIANT: "production" },
        sentryEnabled: true,
      },
      {
        runner,
        processEnv: {
          XPREM_TOKEN: "xprem-cli-token",
          SENTRY_AUTH_TOKEN: "sentry-token",
          GITHUB_STEP_SUMMARY: summaryFile,
        },
      },
    )

    expect(calls[0]?.cmd).toBe("git")
    expect(calls[1]?.cmd).toBe("pnpm")
    expect(calls[1]?.args).toEqual([
      "dlx",
      EOAS_PACKAGE_SPEC,
      "publish",
      "--branch",
      "production",
      "--platform",
      "all",
      "--outputDir",
      "dist",
      "--packageRunner",
      "pnpm exec",
      "--nonInteractive",
      "--emitMetadata",
      "--channel",
      "production",
      "--rollout-percentage",
      "50",
    ])
    expect(calls[1]?.env?.EOO_TOKEN).toBe("xprem-cli-token")
    expect(calls[1]?.env?.APP_VARIANT).toBe("production")

    // Sentry sourcemap upload triggered after successful publish
    expect(calls[2]?.cmd).toBe("pnpm")
    expect(calls[2]?.args).toEqual(["exec", "sentry-expo-upload-sourcemaps", "dist"])

    expect(result.sentryUploaded).toBe(true)
    expect(result.summaryWritten).toBe(true)
    expect(result.updates).toHaveLength(1)
    expect(result.deduplication[0]?.deduplicatedFiles).toBe(6)

    const summaryContent = await readFile(summaryFile, "utf8")
    expect(summaryContent).toContain("22222222-2222-2222-2222-222222222222")
    expect(summaryContent).toContain("fp-1")
    expect(summaryContent).toContain("| ios | 4 | 6 | 10 |")
  })

  it("skips Sentry upload when eoas reports no changes to deploy", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mobile-shared-ota-unchanged-"))
    tempDirs.push(cwd)

    const runner: CommandRunner = {
      run: vi.fn(async (cmd) => {
        if (cmd === "git") {
          return { exitCode: 0, stdout: "", stderr: "" }
        }
        return {
          exitCode: 0,
          stdout: "⚠️ No changes found in the update, nothing to deploy\n",
          stderr: "",
        }
      }),
    }

    const result = await runOtaPublish(
      { cwd, branch: "preview", sentryEnabled: true },
      {
        runner,
        processEnv: { XPREM_TOKEN: "token", SENTRY_AUTH_TOKEN: "sentry-token" },
      },
    )

    expect(result.sentryUploaded).toBe(false)
    expect(runner.run).toHaveBeenCalledTimes(2) // git status + eoas publish only
  })
})
