import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  computeFileSha256,
  readReleaseManifest,
  resolveArtifactPath,
  runReleaseBuild,
  runReleaseSubmit,
  type CommandRunner,
} from "../../src/cli/index.js"

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function createSampleProject() {
  const cwd = await mkdtemp(join(tmpdir(), "mobile-shared-build-"))
  tempDirs.push(cwd)

  const keystorePath = join(cwd, "release.keystore")
  const playJsonPath = join(cwd, "play-service-account.json")
  await writeFile(keystorePath, "mock-keystore")
  await writeFile(playJsonPath, "{}")

  await writeFile(
    join(cwd, "mobile-release.config.json"),
    JSON.stringify({
      appName: "ExampleApp",
      ios: { matchGitUrl: "git@github.com:example-org/certs.git", teamId: "ABCDE12345" },
      android: { projectDir: "android" },
      channels: {
        production: {
          env: { APP_VARIANT: "production", OTA_CHANNEL: "production" },
          ios: {
            bundleIdentifier: "com.example.app",
            scheme: "ExampleApp",
            workspace: "ios/ExampleApp.xcworkspace",
            uploader: "altool",
          },
          android: {
            applicationId: "com.example.app",
            gradleTask: "bundleRelease",
            track: "production",
          },
        },
      },
    }),
    "utf8",
  )

  return { cwd, keystorePath, playJsonPath }
}

describe("runReleaseBuild", () => {
  it("auto-increments store build numbers, runs expo prebuild + Fastlane, and records exact SHA-256 manifest", async () => {
    const { cwd, keystorePath, playJsonPath } = await createSampleProject()
    const summaryFile = join(cwd, "summary.md")
    const calls: Array<{ cmd: string; args: string[]; env?: NodeJS.ProcessEnv }> = []

    const runner: CommandRunner = {
      run: vi.fn(async (cmd, args, opts) => {
        calls.push({ cmd, args, env: opts?.env })

        if (cmd === "git" && args[0] === "status") {
          return { exitCode: 0, stdout: "", stderr: "" }
        }
        if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD") {
          return { exitCode: 0, stdout: "0123456789abcdef\n", stderr: "" }
        }
        if (cmd === "git" && args[1] === "--abbrev-ref") {
          return { exitCode: 0, stdout: "main\n", stderr: "" }
        }
        if (cmd === "bundle" && args[2] === "ios" && args[3] === "lookup_build_number") {
          return { exitCode: 0, stdout: "MOBILE_SHARED_NEXT_BUILD_NUMBER=108\n", stderr: "" }
        }
        if (cmd === "bundle" && args[2] === "android" && args[3] === "lookup_build_number") {
          return { exitCode: 0, stdout: "MOBILE_SHARED_NEXT_BUILD_NUMBER=204\n", stderr: "" }
        }
        if (cmd === "bundle" && args[2] === "ios" && args[3] === "build") {
          const outDir = opts?.env?.MOBILE_RELEASE_OUTPUT_DIR ?? ""
          const ipaFile = join(outDir, "ExampleApp.ipa")
          await mkdir(dirname(ipaFile), { recursive: true })
          await writeFile(ipaFile, "fake-signed-ipa-contents")
          return { exitCode: 0, stdout: "built ios", stderr: "" }
        }
        if (cmd === "bundle" && args[2] === "android" && args[3] === "build") {
          const aabFile = join(cwd, "android/app/build/outputs/bundle/release/app-release.aab")
          await mkdir(dirname(aabFile), { recursive: true })
          await writeFile(aabFile, "fake-signed-aab-contents")
          return { exitCode: 0, stdout: "built android", stderr: "" }
        }
        return { exitCode: 0, stdout: "", stderr: "" }
      }),
    }

    const result = await runReleaseBuild(
      { cwd, channel: "production", platform: "all" },
      {
        runner,
        processEnv: {
          ASC_KEY_ID: "KEY123",
          ASC_ISSUER_ID: "ISSUER123",
          ASC_KEY_CONTENT: "base64-key",
          ANDROID_KEYSTORE_PATH: keystorePath,
          ANDROID_KEYSTORE_PASSWORD: "pass",
          ANDROID_KEY_ALIAS: "alias",
          ANDROID_KEY_PASSWORD: "pass",
          GOOGLE_PLAY_JSON_KEY_PATH: playJsonPath,
          GITHUB_STEP_SUMMARY: summaryFile,
        },
        now: () => new Date("2026-11-29T15:00:00.000Z"),
      },
    )

    // Verify expo prebuild was called locally (zero eas/expo.dev)
    expect(
      calls.some(
        (c) => c.cmd === "pnpm" && c.args.join(" ") === "exec expo prebuild --clean --platform ios",
      ),
    ).toBe(true)
    expect(
      calls.some(
        (c) =>
          c.cmd === "pnpm" && c.args.join(" ") === "exec expo prebuild --clean --platform android",
      ),
    ).toBe(true)
    expect(calls.some((c) => c.cmd.includes("eas") || c.args.includes("eas"))).toBe(false)

    // Verify manifest persisted with portable relative paths, staged binaries, and exact SHA-256 hashes
    const persisted = await readReleaseManifest(result.manifestPath)
    expect(persisted.channel).toBe("production")
    expect(persisted.gitCommitSha).toBe("0123456789abcdef")
    expect(persisted.artifacts.ios?.buildNumber).toBe(108)
    expect(persisted.artifacts.ios?.path).toBe("ios/ExampleApp.ipa")
    const stagedIpa = resolveArtifactPath(result.manifestPath, persisted.artifacts.ios!.path)
    expect(persisted.artifacts.ios?.sha256).toBe(await computeFileSha256(stagedIpa))
    expect(persisted.artifacts.android?.versionCode).toBe(204)
    expect(persisted.artifacts.android?.path).toBe("android/app-release.aab")
    const stagedAab = resolveArtifactPath(result.manifestPath, persisted.artifacts.android!.path)
    expect(persisted.artifacts.android?.sha256).toBe(await computeFileSha256(stagedAab))

    const summary = await readFile(summaryFile, "utf8")
    expect(summary).toContain("Mobile Native Release Build")
    expect(summary).toContain("108")
    expect(summary).toContain("204")

    // Simulate downloading the build/releases/<channel> folder into a completely different directory
    // and verifying + submitting from that relocated artifact bundle.
    const downloadedRoot = await mkdtemp(join(tmpdir(), "mobile-shared-downloaded-"))
    tempDirs.push(downloadedRoot)
    const downloadedChannelDir = join(downloadedRoot, "production")
    await cp(dirname(result.manifestPath), downloadedChannelDir, { recursive: true })
    const relocatedManifest = join(downloadedChannelDir, "release-manifest.json")
    const submitCalls: Array<{ cmd: string; args: string[] }> = []
    await runReleaseSubmit(
      { cwd, channel: "production", platform: "all", manifestPath: relocatedManifest },
      {
        runner: {
          run: vi.fn(async (cmd, args) => {
            submitCalls.push({ cmd, args })
            return { exitCode: 0, stdout: "ok", stderr: "" }
          }),
        },
        processEnv: {},
      },
    )
    expect(submitCalls).toHaveLength(2)
    expect(submitCalls[0]?.args).toContain(
      `ipa:${join(downloadedChannelDir, "ios/ExampleApp.ipa")}`,
    )
    expect(submitCalls[1]?.args).toContain(
      `artifact:${join(downloadedChannelDir, "android/app-release.aab")}`,
    )
  })

  it("preserves sibling platform records when building iOS then Android sequentially for the same commit", async () => {
    const { cwd, keystorePath, playJsonPath } = await createSampleProject()
    const runner: CommandRunner = {
      run: vi.fn(async (cmd, args, opts) => {
        if (cmd === "git" && args[0] === "status") return { exitCode: 0, stdout: "", stderr: "" }
        if (cmd === "git" && args[0] === "rev-parse")
          return { exitCode: 0, stdout: "abcdef1234567890\n", stderr: "" }
        if (cmd === "git" && args[1] === "--abbrev-ref")
          return { exitCode: 0, stdout: "main\n", stderr: "" }
        if (cmd === "bundle" && args[3] === "lookup_build_number")
          return { exitCode: 0, stdout: "MOBILE_SHARED_NEXT_BUILD_NUMBER=50\n", stderr: "" }
        if (cmd === "bundle" && args[2] === "ios" && args[3] === "build") {
          const ipa = join(opts?.env?.MOBILE_RELEASE_OUTPUT_DIR ?? "", "ExampleApp.ipa")
          await mkdir(dirname(ipa), { recursive: true })
          await writeFile(ipa, "ios-binary")
          return { exitCode: 0, stdout: "", stderr: "" }
        }
        if (cmd === "bundle" && args[2] === "android" && args[3] === "build") {
          const aab = join(cwd, "android/app/build/outputs/bundle/release/app-release.aab")
          await mkdir(dirname(aab), { recursive: true })
          await writeFile(aab, "android-binary")
          return { exitCode: 0, stdout: "", stderr: "" }
        }
        return { exitCode: 0, stdout: "", stderr: "" }
      }),
    }
    const env = {
      ASC_KEY_ID: "KEY123",
      ASC_ISSUER_ID: "ISSUER123",
      ASC_KEY_CONTENT: "base64-key",
      ANDROID_KEYSTORE_PATH: keystorePath,
      ANDROID_KEYSTORE_PASSWORD: "pass",
      ANDROID_KEY_ALIAS: "alias",
      ANDROID_KEY_PASSWORD: "pass",
      GOOGLE_PLAY_JSON_KEY_PATH: playJsonPath,
    }

    await runReleaseBuild(
      { cwd, channel: "production", platform: "ios" },
      { runner, processEnv: env },
    )
    const afterAndroid = await runReleaseBuild(
      { cwd, channel: "production", platform: "android" },
      { runner, processEnv: env },
    )
    const persisted = await readReleaseManifest(afterAndroid.manifestPath)
    expect(persisted.artifacts.ios?.path).toBe("ios/ExampleApp.ipa")
    expect(persisted.artifacts.android?.path).toBe("android/app-release.aab")
  })
})
