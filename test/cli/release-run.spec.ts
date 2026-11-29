import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { runRelease, type CommandRunner } from "../../src/cli/index.js"

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe("runRelease (combined build -> verify -> submit)", () => {
  it("aborts submit if the verification step mutates or rebuilds the binary", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mobile-shared-combined-"))
    tempDirs.push(cwd)

    await writeFile(
      join(cwd, "mobile-release.config.json"),
      JSON.stringify({
        appName: "ExampleApp",
        ios: { matchGitUrl: "git@github.com:example-org/certs.git" },
        channels: {
          preview: {
            ios: {
              bundleIdentifier: "com.example.app.preview",
              scheme: "ExampleAppPreview",
              workspace: "ios/ExampleAppPreview.xcworkspace",
              uploader: "pilot",
            },
          },
        },
      }),
      "utf8",
    )

    let builtIpaPath = ""
    const submitCalled = vi.fn()

    const runner: CommandRunner = {
      run: vi.fn(async (cmd, args, opts) => {
        if (cmd === "git" && args[0] === "status") {
          return { exitCode: 0, stdout: "", stderr: "" }
        }
        if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD") {
          return { exitCode: 0, stdout: "abcdef123456\n", stderr: "" }
        }
        if (cmd === "git" && args[1] === "--abbrev-ref") {
          return { exitCode: 0, stdout: "main\n", stderr: "" }
        }
        if (cmd === "bundle" && args[3] === "lookup_build_number") {
          return { exitCode: 0, stdout: "MOBILE_SHARED_NEXT_BUILD_NUMBER=15\n", stderr: "" }
        }
        if (cmd === "bundle" && args[3] === "build") {
          builtIpaPath = join(opts?.env?.MOBILE_RELEASE_OUTPUT_DIR ?? "", "ExampleAppPreview.ipa")
          await mkdir(dirname(builtIpaPath), { recursive: true })
          await writeFile(builtIpaPath, "original-verified-ipa")
          return { exitCode: 0, stdout: "", stderr: "" }
        }
        if (cmd === "sh") {
          // Simulate a rogue verification hook overwriting the artifact
          await writeFile(builtIpaPath, "mutated-during-verify")
          return { exitCode: 0, stdout: "", stderr: "" }
        }
        if (cmd === "bundle" && args[3] === "submit") {
          submitCalled()
          return { exitCode: 0, stdout: "", stderr: "" }
        }
        return { exitCode: 0, stdout: "", stderr: "" }
      }),
    }

    await expect(
      runRelease(
        {
          cwd,
          channel: "preview",
          platform: "ios",
          verifyCommand: "echo verifying",
        },
        {
          runner,
          processEnv: {
            ASC_KEY_ID: "KEY",
            ASC_ISSUER_ID: "ISSUER",
            ASC_KEY_CONTENT: "KEY_CONTENT",
          },
        },
      ),
    ).rejects.toMatchObject({
      name: "ReleaseGuardError",
      code: "ARTIFACT_SHA_MISMATCH",
    })

    expect(submitCalled).not.toHaveBeenCalled()
  })
})
