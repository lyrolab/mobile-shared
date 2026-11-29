import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { EOAS_PACKAGE_SPEC, runOtaRollback, type CommandRunner } from "../../src/cli/index.js"

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe("runOtaRollback", () => {
  it("invokes pinned eoas@3.2.8 rollback --nonInteractive and writes step summary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mobile-shared-rollback-"))
    tempDirs.push(dir)
    const summaryFile = join(dir, "summary.md")

    const runner: CommandRunner = {
      run: vi.fn(async () => ({ exitCode: 0, stdout: "rolled back", stderr: "" })),
    }

    const result = await runOtaRollback(
      {
        cwd: dir,
        branch: "production",
        platform: "ios",
        serverUrl: "https://ota.example.com",
      },
      {
        runner,
        processEnv: {
          XPREM_TOKEN: "cli-token",
          GITHUB_STEP_SUMMARY: summaryFile,
        },
      },
    )

    expect(runner.run).toHaveBeenCalledWith(
      "pnpm",
      [
        "dlx",
        EOAS_PACKAGE_SPEC,
        "rollback",
        "--branch",
        "production",
        "--platform",
        "ios",
        "--nonInteractive",
        "--serverUrl",
        "https://ota.example.com",
      ],
      expect.objectContaining({
        env: expect.objectContaining({ EOO_TOKEN: "cli-token" }),
      }),
    )

    expect(result.summaryWritten).toBe(true)
    const summary = await readFile(summaryFile, "utf8")
    expect(summary).toContain("Mobile OTA Rollback")
    expect(summary).toContain("`production`")
  })
})
