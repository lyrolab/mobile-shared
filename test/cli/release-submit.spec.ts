import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  computeFileSha256,
  runReleaseSubmit,
  writeReleaseManifest,
  type CommandRunner,
  type ReleaseManifest,
} from "../../src/cli/index.js"

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe("runReleaseSubmit", () => {
  it("submits exact verified iOS & Android artifacts directly without running prebuild or build", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mobile-shared-submit-"))
    tempDirs.push(cwd)

    const ipaPath = join(cwd, "ExampleApp.ipa")
    const aabPath = join(cwd, "app-release.aab")
    await writeFile(ipaPath, "exact-ipa-bytes")
    await writeFile(aabPath, "exact-aab-bytes")

    await writeFile(
      join(cwd, "mobile-release.config.json"),
      JSON.stringify({
        appName: "ExampleApp",
        channels: {
          production: {
            ios: {
              bundleIdentifier: "com.example.app",
              scheme: "ExampleApp",
              workspace: "ios/ExampleApp.xcworkspace",
              uploader: "altool",
            },
            android: {
              applicationId: "com.example.app",
              track: "production",
            },
          },
        },
      }),
      "utf8",
    )

    const manifestPath = join(cwd, "release-manifest.json")
    const manifest: ReleaseManifest = {
      schemaVersion: 1,
      appName: "ExampleApp",
      channel: "production",
      gitCommitSha: "abcdef0123456789",
      gitBranch: "main",
      createdAt: "2026-11-29T15:00:00.000Z",
      artifacts: {
        ios: {
          path: ipaPath,
          sha256: await computeFileSha256(ipaPath),
          sizeBytes: 15,
          bundleIdentifier: "com.example.app",
          buildNumber: 108,
          exportMethod: "app-store",
          uploader: "altool",
        },
        android: {
          path: aabPath,
          sha256: await computeFileSha256(aabPath),
          sizeBytes: 15,
          applicationId: "com.example.app",
          versionCode: 204,
          track: "production",
        },
      },
    }
    await writeReleaseManifest(manifestPath, manifest)

    const calls: Array<{ cmd: string; args: string[] }> = []
    const runner: CommandRunner = {
      run: vi.fn(async (cmd, args) => {
        calls.push({ cmd, args })
        return { exitCode: 0, stdout: "uploaded", stderr: "" }
      }),
    }

    const result = await runReleaseSubmit(
      { cwd, channel: "production", platform: "all", manifestPath },
      { runner, processEnv: {} },
    )

    expect(result.submittedPlatforms).toEqual(["ios", "android"])
    expect(calls).toEqual([
      {
        cmd: "bundle",
        args: [
          "exec",
          "fastlane",
          "ios",
          "submit",
          "channel:production",
          `ipa:${ipaPath}`,
          "uploader:altool",
        ],
      },
      {
        cmd: "bundle",
        args: [
          "exec",
          "fastlane",
          "android",
          "submit",
          "channel:production",
          `artifact:${aabPath}`,
          "track:production",
        ],
      },
    ])
  })
})
