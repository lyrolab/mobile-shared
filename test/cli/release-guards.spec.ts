import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  assertManifestReadyForSubmit,
  assertMonotonicBuildNumber,
  computeFileSha256,
  ReleaseGuardError,
  type ChannelReleaseConfig,
  type ReleaseManifest,
} from "../../src/cli/index.js"

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

const productionChannel: ChannelReleaseConfig = {
  ios: {
    bundleIdentifier: "com.example.app",
    scheme: "ExampleApp",
    workspace: "ios/ExampleApp.xcworkspace",
    uploader: "pilot",
  },
  android: {
    applicationId: "com.example.app",
    track: "production",
  },
}

describe("release safety guards", () => {
  it("blocks cross-channel promotion (e.g. preview manifest submitted to production)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mobile-shared-guard-"))
    tempDirs.push(dir)
    const ipaPath = join(dir, "ExampleApp.ipa")
    await writeFile(ipaPath, "binary-v1")
    const sha = await computeFileSha256(ipaPath)

    const previewManifest: ReleaseManifest = {
      schemaVersion: 1,
      appName: "ExampleApp",
      channel: "preview",
      gitCommitSha: "deadbeef",
      gitBranch: "main",
      createdAt: "2026-11-29T12:00:00.000Z",
      artifacts: {
        ios: {
          path: ipaPath,
          sha256: sha,
          sizeBytes: 9,
          bundleIdentifier: "com.example.app.preview",
          buildNumber: 42,
          exportMethod: "app-store",
          uploader: "pilot",
        },
      },
    }

    await expect(
      assertManifestReadyForSubmit({
        manifest: previewManifest,
        targetChannel: "production",
        channelConfig: productionChannel,
        platforms: ["ios"],
      }),
    ).rejects.toMatchObject({
      name: "ReleaseGuardError",
      code: "CROSS_CHANNEL_PROMOTION",
    })
  })

  it("blocks upload if artifact was modified or rebuilt after SHA recording", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mobile-shared-sha-"))
    tempDirs.push(dir)
    const aabPath = join(dir, "app-release.aab")
    await writeFile(aabPath, "verified-artifact-bytes")
    const verifiedSha = await computeFileSha256(aabPath)

    // Simulate an accidental rebuild or tampering between verification and upload
    await writeFile(aabPath, "rebuilt-different-bytes")

    const manifest: ReleaseManifest = {
      schemaVersion: 1,
      appName: "ExampleApp",
      channel: "production",
      gitCommitSha: "deadbeef",
      gitBranch: "main",
      createdAt: "2026-11-29T12:00:00.000Z",
      artifacts: {
        android: {
          path: aabPath,
          sha256: verifiedSha,
          sizeBytes: 23,
          applicationId: "com.example.app",
          versionCode: 10,
          track: "production",
        },
      },
    }

    await expect(
      assertManifestReadyForSubmit({
        manifest,
        targetChannel: "production",
        channelConfig: productionChannel,
        platforms: ["android"],
      }),
    ).rejects.toMatchObject({
      name: "ReleaseGuardError",
      code: "ARTIFACT_SHA_MISMATCH",
    })
  })

  it("blocks bundleIdentifier mismatch even within the same channel name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mobile-shared-id-"))
    tempDirs.push(dir)
    const ipaPath = join(dir, "ExampleApp.ipa")
    await writeFile(ipaPath, "ipa-bytes")
    const sha = await computeFileSha256(ipaPath)

    const manifest: ReleaseManifest = {
      schemaVersion: 1,
      appName: "ExampleApp",
      channel: "production",
      gitCommitSha: "deadbeef",
      gitBranch: "main",
      createdAt: "2026-11-29T12:00:00.000Z",
      artifacts: {
        ios: {
          path: ipaPath,
          sha256: sha,
          sizeBytes: 9,
          bundleIdentifier: "com.example.app.wrong",
          buildNumber: 12,
          exportMethod: "app-store",
          uploader: "pilot",
        },
      },
    }

    await expect(
      assertManifestReadyForSubmit({
        manifest,
        targetChannel: "production",
        channelConfig: productionChannel,
        platforms: ["ios"],
      }),
    ).rejects.toMatchObject({
      name: "ReleaseGuardError",
      code: "IDENTIFIER_MISMATCH",
    })
  })

  it("blocks commit mismatch when expectedCommitSha is provided", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mobile-shared-commit-"))
    tempDirs.push(dir)
    const ipaPath = join(dir, "ExampleApp.ipa")
    await writeFile(ipaPath, "ipa-bytes")
    const sha = await computeFileSha256(ipaPath)

    const manifest: ReleaseManifest = {
      schemaVersion: 1,
      appName: "ExampleApp",
      channel: "production",
      gitCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      gitBranch: "main",
      createdAt: "2026-11-29T12:00:00.000Z",
      artifacts: {
        ios: {
          path: ipaPath,
          sha256: sha,
          sizeBytes: 9,
          bundleIdentifier: "com.example.app",
          buildNumber: 12,
          exportMethod: "app-store",
          uploader: "pilot",
        },
      },
    }

    await expect(
      assertManifestReadyForSubmit({
        manifest,
        targetChannel: "production",
        channelConfig: productionChannel,
        platforms: ["ios"],
        expectedCommitSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      }),
    ).rejects.toMatchObject({
      name: "ReleaseGuardError",
      code: "COMMIT_MISMATCH",
    })
  })

  it("enforces monotonic store build numbers", () => {
    expect(() => assertMonotonicBuildNumber(41, 41, { platform: "ios" })).toThrow(ReleaseGuardError)

    expect(() => assertMonotonicBuildNumber(42, 41, { platform: "ios" })).not.toThrow()

    expect(() =>
      assertMonotonicBuildNumber(40, 41, { platform: "ios", allowNonMonotonic: true }),
    ).not.toThrow()
  })
})
