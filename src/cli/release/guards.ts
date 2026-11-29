import { existsSync } from "node:fs"

import type { ConcretePlatform } from "../args.js"
import type { ChannelReleaseConfig } from "./config.js"
import { computeFileSha256, resolveArtifactPath, type ReleaseManifest } from "./manifest.js"

export class ReleaseGuardError extends Error {
  readonly code:
    | "CROSS_CHANNEL_PROMOTION"
    | "COMMIT_MISMATCH"
    | "IDENTIFIER_MISMATCH"
    | "MISSING_ARTIFACT_RECORD"
    | "ARTIFACT_NOT_FOUND"
    | "ARTIFACT_SHA_MISMATCH"
    | "NON_MONOTONIC_BUILD_NUMBER"

  constructor(code: ReleaseGuardError["code"], message: string) {
    super(message)
    this.name = "ReleaseGuardError"
    this.code = code
  }
}

export function assertMonotonicBuildNumber(
  requestedBuildNumber: number,
  storeLatestBuildNumber: number,
  options: { platform: ConcretePlatform; allowNonMonotonic?: boolean },
): void {
  if (options.allowNonMonotonic) {
    return
  }
  if (requestedBuildNumber <= storeLatestBuildNumber) {
    throw new ReleaseGuardError(
      "NON_MONOTONIC_BUILD_NUMBER",
      `Refusing to build ${options.platform} with build number ${requestedBuildNumber}: store already has build number ${storeLatestBuildNumber}. Use >= ${storeLatestBuildNumber + 1} (or omit --build-number to auto-increment).`,
    )
  }
}

export async function assertManifestReadyForSubmit(params: {
  manifest: ReleaseManifest
  manifestPath?: string
  targetChannel: string
  channelConfig: ChannelReleaseConfig
  platforms: ConcretePlatform[]
  expectedCommitSha?: string
  verifyArtifactSha?: boolean
}): Promise<void> {
  const {
    manifest,
    manifestPath,
    targetChannel,
    channelConfig,
    platforms,
    expectedCommitSha,
    verifyArtifactSha = true,
  } = params

  if (manifest.channel !== targetChannel) {
    throw new ReleaseGuardError(
      "CROSS_CHANNEL_PROMOTION",
      `Cross-channel promotion is forbidden: manifest was built for channel "${manifest.channel}" (commit ${manifest.gitCommitSha}), cannot submit to channel "${targetChannel}". Build a dedicated binary for "${targetChannel}" instead.`,
    )
  }

  if (expectedCommitSha && manifest.gitCommitSha !== expectedCommitSha) {
    throw new ReleaseGuardError(
      "COMMIT_MISMATCH",
      `Manifest commit mismatch: artifact was built from commit "${manifest.gitCommitSha}", but submit expects commit "${expectedCommitSha}".`,
    )
  }

  for (const platform of platforms) {
    if (platform === "ios") {
      const iosArtifact = manifest.artifacts.ios
      if (!iosArtifact) {
        throw new ReleaseGuardError(
          "MISSING_ARTIFACT_RECORD",
          `Manifest for channel "${manifest.channel}" does not contain an iOS artifact record.`,
        )
      }
      if (!channelConfig.ios) {
        throw new ReleaseGuardError(
          "IDENTIFIER_MISMATCH",
          `Channel "${targetChannel}" does not define iOS release settings.`,
        )
      }
      if (iosArtifact.bundleIdentifier !== channelConfig.ios.bundleIdentifier) {
        throw new ReleaseGuardError(
          "IDENTIFIER_MISMATCH",
          `iOS bundleIdentifier mismatch: manifest artifact has "${iosArtifact.bundleIdentifier}", but channel "${targetChannel}" expects "${channelConfig.ios.bundleIdentifier}".`,
        )
      }

      if (verifyArtifactSha) {
        const resolvedPath = manifestPath
          ? resolveArtifactPath(manifestPath, iosArtifact.path)
          : iosArtifact.path
        await assertArtifactShaMatches("ios", resolvedPath, iosArtifact.sha256)
      }
    }

    if (platform === "android") {
      const androidArtifact = manifest.artifacts.android
      if (!androidArtifact) {
        throw new ReleaseGuardError(
          "MISSING_ARTIFACT_RECORD",
          `Manifest for channel "${manifest.channel}" does not contain an Android artifact record.`,
        )
      }
      if (!channelConfig.android) {
        throw new ReleaseGuardError(
          "IDENTIFIER_MISMATCH",
          `Channel "${targetChannel}" does not define Android release settings.`,
        )
      }
      if (androidArtifact.applicationId !== channelConfig.android.applicationId) {
        throw new ReleaseGuardError(
          "IDENTIFIER_MISMATCH",
          `Android applicationId mismatch: manifest artifact has "${androidArtifact.applicationId}", but channel "${targetChannel}" expects "${channelConfig.android.applicationId}".`,
        )
      }

      if (verifyArtifactSha) {
        const resolvedPath = manifestPath
          ? resolveArtifactPath(manifestPath, androidArtifact.path)
          : androidArtifact.path
        await assertArtifactShaMatches("android", resolvedPath, androidArtifact.sha256)
      }
    }
  }
}

async function assertArtifactShaMatches(
  platform: ConcretePlatform,
  artifactPath: string,
  expectedSha256: string,
): Promise<void> {
  if (!existsSync(artifactPath)) {
    throw new ReleaseGuardError(
      "ARTIFACT_NOT_FOUND",
      `Verified ${platform} artifact is missing at "${artifactPath}". Refusing to rebuild before upload.`,
    )
  }

  const actualSha256 = await computeFileSha256(artifactPath)
  if (actualSha256 !== expectedSha256) {
    throw new ReleaseGuardError(
      "ARTIFACT_SHA_MISMATCH",
      `Artifact integrity guard failed for ${platform} ("${artifactPath}"): expected SHA-256 ${expectedSha256}, found ${actualSha256}. Refusing to upload a modified or rebuilt binary.`,
    )
  }
}
