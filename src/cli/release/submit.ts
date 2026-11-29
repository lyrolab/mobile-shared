import { resolve } from "node:path"

import { getFastlaneHelpersPath } from "../../fastlane/index.js"
import {
  expandTargetPlatforms,
  parseTargetPlatform,
  type ConcretePlatform,
  type TargetPlatform,
} from "../args.js"
import { createSpawnCommandRunner, runOrThrow, type CommandRunner } from "../runner.js"
import { appendStepSummary } from "../summary.js"
import { getChannelConfig, loadMobileReleaseConfig, type IosUploader } from "./config.js"
import { resolveFastlaneInvocation } from "./fastlane-cmd.js"
import { assertManifestReadyForSubmit } from "./guards.js"
import {
  DEFAULT_RELEASE_MANIFEST_FILE,
  readReleaseManifest,
  resolveArtifactPath,
  type ReleaseManifest,
} from "./manifest.js"

export interface ReleaseSubmitOptions {
  channel: string
  platform?: TargetPlatform
  configPath?: string
  manifestPath?: string
  expectedCommitSha?: string
  iosUploader?: IosUploader
  androidTrack?: string
  changelog?: string
  env?: Record<string, string>
  dryRun?: boolean
  cwd?: string
}

export interface ReleaseSubmitDeps {
  runner?: CommandRunner
  processEnv?: NodeJS.ProcessEnv
  fastlaneHelperPath?: string
  log?: (message: string) => void
}

export interface ReleaseSubmitResult {
  manifest: ReleaseManifest
  manifestPath: string
  submittedPlatforms: ConcretePlatform[]
  summaryWritten: boolean
  summaryMarkdown: string
  dryRun: boolean
}

export function formatReleaseSubmitSummary(
  manifest: ReleaseManifest,
  submittedPlatforms: ConcretePlatform[],
  dryRun: boolean,
): string {
  const lines = [
    `## Mobile Native Release Submit${dryRun ? " (Dry Run)" : ""}`,
    "",
    `- **App:** \`${manifest.appName}\``,
    `- **Channel:** \`${manifest.channel}\``,
    `- **Commit:** \`${manifest.gitCommitSha}\``,
    `- **Submitted Platforms:** ${submittedPlatforms.map((p) => `\`${p}\``).join(", ")}`,
    "",
    "| Platform | Identifier | Build / Version Code | Verified SHA-256 |",
    "| --- | --- | ---: | --- |",
  ]

  if (submittedPlatforms.includes("ios") && manifest.artifacts.ios) {
    const a = manifest.artifacts.ios
    lines.push(`| ios | \`${a.bundleIdentifier}\` | ${a.buildNumber} | \`${a.sha256}\` |`)
  }
  if (submittedPlatforms.includes("android") && manifest.artifacts.android) {
    const a = manifest.artifacts.android
    lines.push(`| android | \`${a.applicationId}\` | ${a.versionCode} | \`${a.sha256}\` |`)
  }

  lines.push("")
  return lines.join("\n")
}

export async function runReleaseSubmit(
  options: ReleaseSubmitOptions,
  deps: ReleaseSubmitDeps = {},
): Promise<ReleaseSubmitResult> {
  const runner = deps.runner ?? createSpawnCommandRunner()
  const baseEnv = deps.processEnv ?? process.env
  const fastlaneHelperPath = deps.fastlaneHelperPath ?? getFastlaneHelpersPath()
  const log = deps.log ?? ((msg: string) => console.log(msg))

  const channel = options.channel?.trim()
  if (!channel) {
    throw new Error("Missing required --channel for release submit.")
  }

  const targetPlatform = parseTargetPlatform(options.platform)
  const platforms = expandTargetPlatforms(targetPlatform)
  const cwd = resolve(options.cwd ?? process.cwd())
  const dryRun = Boolean(options.dryRun)

  const { config, configPath } = await loadMobileReleaseConfig(cwd, options.configPath)
  const channelConfig = getChannelConfig(config, channel)

  const defaultManifestPath = resolve(
    cwd,
    config.outputDir ?? "build/releases",
    channel,
    DEFAULT_RELEASE_MANIFEST_FILE,
  )
  const manifestPath = resolve(cwd, options.manifestPath ?? defaultManifestPath)
  const manifest = await readReleaseManifest(manifestPath)

  // Always enforce cross-channel, commit, identifier, and exact SHA-256 integrity guards before uploading.
  await assertManifestReadyForSubmit({
    manifest,
    manifestPath,
    targetChannel: channel,
    channelConfig,
    platforms,
    expectedCommitSha: options.expectedCommitSha?.trim() || undefined,
    verifyArtifactSha: true,
  })

  const mergedEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...channelConfig.env,
    ...options.env,
    MOBILE_RELEASE_CONFIG: configPath,
    MOBILE_RELEASE_CHANNEL: channel,
    MOBILE_SHARED_FASTLANE_HELPER: fastlaneHelperPath,
  }

  for (const platform of platforms) {
    if (platform === "ios") {
      const iosArtifact = manifest.artifacts.ios
      if (!iosArtifact) {
        throw new Error("Missing verified iOS artifact in manifest.")
      }
      const resolvedIpaPath = resolveArtifactPath(manifestPath, iosArtifact.path)
      const uploader =
        options.iosUploader ?? iosArtifact.uploader ?? channelConfig.ios?.uploader ?? "pilot"
      const args = [
        "ios",
        "submit",
        `channel:${channel}`,
        `ipa:${resolvedIpaPath}`,
        `uploader:${uploader}`,
      ]
      if (options.changelog) {
        args.push(`changelog:${options.changelog}`)
      }
      const submitInvocation = resolveFastlaneInvocation(cwd, args, {
        ...mergedEnv,
        MOBILE_RELEASE_ARTIFACT_PATH: resolvedIpaPath,
      })

      if (dryRun) {
        log(`[dry-run] ${submitInvocation.command} ${submitInvocation.args.join(" ")}`)
      } else {
        await runOrThrow(runner, submitInvocation.command, submitInvocation.args, {
          cwd,
          env: submitInvocation.env,
          streamOutput: true,
        })
      }
    }

    if (platform === "android") {
      const androidArtifact = manifest.artifacts.android
      if (!androidArtifact) {
        throw new Error("Missing verified Android artifact in manifest.")
      }
      const resolvedAndroidPath = resolveArtifactPath(manifestPath, androidArtifact.path)
      const track =
        options.androidTrack ?? androidArtifact.track ?? channelConfig.android?.track ?? "internal"
      const args = [
        "android",
        "submit",
        `channel:${channel}`,
        `artifact:${resolvedAndroidPath}`,
        `track:${track}`,
      ]
      const submitInvocation = resolveFastlaneInvocation(cwd, args, {
        ...mergedEnv,
        MOBILE_RELEASE_ARTIFACT_PATH: resolvedAndroidPath,
      })

      if (dryRun) {
        log(`[dry-run] ${submitInvocation.command} ${submitInvocation.args.join(" ")}`)
      } else {
        await runOrThrow(runner, submitInvocation.command, submitInvocation.args, {
          cwd,
          env: submitInvocation.env,
          streamOutput: true,
        })
      }
    }
  }

  const summaryMarkdown = formatReleaseSubmitSummary(manifest, platforms, dryRun)
  const summaryWritten = await appendStepSummary(summaryMarkdown, mergedEnv)

  return {
    manifest,
    manifestPath,
    submittedPlatforms: platforms,
    summaryWritten,
    summaryMarkdown,
    dryRun,
  }
}
