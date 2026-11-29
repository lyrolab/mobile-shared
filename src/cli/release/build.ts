import { existsSync } from "node:fs"
import { copyFile, mkdir } from "node:fs/promises"
import { basename, resolve } from "node:path"

import { getFastlaneHelpersPath } from "../../fastlane/index.js"
import {
  expandTargetPlatforms,
  parsePositiveInt,
  parseTargetPlatform,
  type ConcretePlatform,
  type TargetPlatform,
} from "../args.js"
import { assertCleanGitTree, getGitMetadata } from "../git.js"
import { createSpawnCommandRunner, runOrThrow, type CommandRunner } from "../runner.js"
import { appendStepSummary } from "../summary.js"
import {
  getChannelConfig,
  loadMobileReleaseConfig,
  type ChannelReleaseConfig,
  type MobileReleaseConfig,
} from "./config.js"
import { resolveFastlaneInvocation } from "./fastlane-cmd.js"
import { assertMonotonicBuildNumber } from "./guards.js"
import {
  DEFAULT_RELEASE_MANIFEST_FILE,
  inspectArtifactFile,
  readReleaseManifest,
  RELEASE_MANIFEST_SCHEMA_VERSION,
  toManifestArtifactPath,
  writeReleaseManifest,
  type AndroidArtifactRecord,
  type IosArtifactRecord,
  type ReleaseManifest,
} from "./manifest.js"

export interface ReleaseBuildOptions {
  channel: string
  platform?: TargetPlatform
  configPath?: string
  manifestPath?: string
  outputDir?: string
  buildNumber?: number
  skipPrebuild?: boolean
  skipBuildNumberLookup?: boolean
  allowDirty?: boolean
  allowNonMonotonic?: boolean
  env?: Record<string, string>
  dryRun?: boolean
  cwd?: string
}

export interface ReleaseBuildDeps {
  runner?: CommandRunner
  processEnv?: NodeJS.ProcessEnv
  fastlaneHelperPath?: string
  now?: () => Date
  log?: (message: string) => void
}

export interface ReleaseBuildResult {
  manifest: ReleaseManifest
  manifestPath: string
  summaryWritten: boolean
  summaryMarkdown: string
  dryRun: boolean
}

const NEXT_BUILD_NUMBER_RE = /MOBILE_SHARED_NEXT_BUILD_NUMBER=(\d+)/

export function parseNextBuildNumberOutput(stdout: string, platform: ConcretePlatform): number {
  const match = NEXT_BUILD_NUMBER_RE.exec(stdout)
  if (!match?.[1]) {
    throw new Error(
      `Could not parse next ${platform} build number from Fastlane output (expected MOBILE_SHARED_NEXT_BUILD_NUMBER=<n>).`,
    )
  }
  const nextNumber = Number(match[1])
  if (!Number.isInteger(nextNumber) || nextNumber <= 0) {
    throw new Error(`Invalid next ${platform} build number parsed from Fastlane: "${match[1]}".`)
  }
  return nextNumber
}

function validatePlatformSigningEnv(
  platform: ConcretePlatform,
  config: MobileReleaseConfig,
  channelConfig: ChannelReleaseConfig,
  env: NodeJS.ProcessEnv,
  options: { skipBuildNumberLookup: boolean },
): void {
  if (platform === "ios") {
    if (!channelConfig.ios) {
      throw new Error("iOS release build requested, but channel has no ios configuration.")
    }
    if (!env.ASC_KEY_ID?.trim() || !env.ASC_ISSUER_ID?.trim()) {
      throw new Error(
        "Missing App Store Connect API credentials: ASC_KEY_ID and ASC_ISSUER_ID are required for iOS release builds.",
      )
    }
    const hasContent = Boolean(env.ASC_KEY_CONTENT?.trim())
    const keyPath = env.ASC_KEY_PATH?.trim()
    if (!hasContent && !keyPath) {
      throw new Error("Missing App Store Connect private key: set ASC_KEY_CONTENT or ASC_KEY_PATH.")
    }
    if (!hasContent && keyPath && !existsSync(keyPath)) {
      throw new Error(`ASC_KEY_PATH file does not exist: "${keyPath}".`)
    }
    if (!config.ios?.matchGitUrl?.trim() && !env.MATCH_GIT_URL?.trim()) {
      throw new Error(
        "Missing Fastlane match repository URL: set ios.matchGitUrl in mobile-release.config.json or MATCH_GIT_URL.",
      )
    }
  }

  if (platform === "android") {
    if (!channelConfig.android) {
      throw new Error("Android release build requested, but channel has no android configuration.")
    }
    const androidGlobal = config.android ?? {}
    const keystorePathEnv = androidGlobal.keystorePathEnv ?? "ANDROID_KEYSTORE_PATH"
    const keystorePasswordEnv = androidGlobal.keystorePasswordEnv ?? "ANDROID_KEYSTORE_PASSWORD"
    const keyAliasEnv = androidGlobal.keyAliasEnv ?? "ANDROID_KEY_ALIAS"
    const keyPasswordEnv = androidGlobal.keyPasswordEnv ?? "ANDROID_KEY_PASSWORD"

    const keystorePath = env[keystorePathEnv]?.trim()
    if (!keystorePath) {
      throw new Error(`Missing Android keystore path env var: ${keystorePathEnv}.`)
    }
    if (!existsSync(keystorePath)) {
      throw new Error(
        `Android keystore file does not exist at "${keystorePath}" (${keystorePathEnv}).`,
      )
    }
    for (const envName of [keystorePasswordEnv, keyAliasEnv, keyPasswordEnv]) {
      if (!env[envName]?.trim()) {
        throw new Error(`Missing Android signing env var: ${envName}.`)
      }
    }

    if (!options.skipBuildNumberLookup) {
      const jsonKeyEnv = androidGlobal.serviceAccountJsonPathEnv ?? "GOOGLE_PLAY_JSON_KEY_PATH"
      const jsonKeyPath = env[jsonKeyEnv]?.trim()
      if (!jsonKeyPath) {
        throw new Error(
          `Missing Google Play service account JSON env var: ${jsonKeyEnv} (required for build-number lookup; or pass --skip-build-number-lookup with --build-number).`,
        )
      }
      if (!existsSync(jsonKeyPath)) {
        throw new Error(`Google Play service account JSON file does not exist at "${jsonKeyPath}".`)
      }
    }
  }
}

export function resolveDefaultAndroidArtifactPath(
  cwd: string,
  config: MobileReleaseConfig,
  channelConfig: ChannelReleaseConfig,
): string {
  const androidCfg = channelConfig.android
  if (!androidCfg) {
    throw new Error("Channel has no Android configuration.")
  }
  if (androidCfg.artifactPath) {
    return resolve(cwd, androidCfg.artifactPath)
  }
  const projectDir = config.android?.projectDir ?? "android"
  const task = androidCfg.gradleTask ?? "bundleRelease"
  if (task.toLowerCase().includes("assemble")) {
    return resolve(cwd, projectDir, "app/build/outputs/apk/release/app-release.apk")
  }
  return resolve(cwd, projectDir, "app/build/outputs/bundle/release/app-release.aab")
}

export function formatReleaseBuildSummary(manifest: ReleaseManifest, dryRun: boolean): string {
  const lines = [
    `## Mobile Native Release Build${dryRun ? " (Dry Run)" : ""}`,
    "",
    `- **App:** \`${manifest.appName}\``,
    `- **Channel:** \`${manifest.channel}\``,
    `- **Commit:** \`${manifest.gitCommitSha}\` (\`${manifest.gitBranch}\`)`,
    "",
    "| Platform | Identifier | Build / Version Code | SHA-256 | Artifact |",
    "| --- | --- | ---: | --- | --- |",
  ]

  if (manifest.artifacts.ios) {
    const a = manifest.artifacts.ios
    lines.push(
      `| ios | \`${a.bundleIdentifier}\` | ${a.buildNumber} | \`${a.sha256.slice(0, 16)}...\` | \`${a.path}\` |`,
    )
  }
  if (manifest.artifacts.android) {
    const a = manifest.artifacts.android
    lines.push(
      `| android | \`${a.applicationId}\` | ${a.versionCode} | \`${a.sha256.slice(0, 16)}...\` | \`${a.path}\` |`,
    )
  }

  lines.push("")
  return lines.join("\n")
}

export async function runReleaseBuild(
  options: ReleaseBuildOptions,
  deps: ReleaseBuildDeps = {},
): Promise<ReleaseBuildResult> {
  const runner = deps.runner ?? createSpawnCommandRunner()
  const baseEnv = deps.processEnv ?? process.env
  const fastlaneHelperPath = deps.fastlaneHelperPath ?? getFastlaneHelpersPath()
  const now = deps.now ?? (() => new Date())
  const log = deps.log ?? ((msg: string) => console.log(msg))

  const channel = options.channel?.trim()
  if (!channel) {
    throw new Error("Missing required --channel for release build.")
  }

  const targetPlatform = parseTargetPlatform(options.platform)
  const platforms = expandTargetPlatforms(targetPlatform)
  const cwd = resolve(options.cwd ?? process.cwd())
  const requestedBuildNumber = parsePositiveInt(options.buildNumber, "--build-number")
  const skipBuildNumberLookup = Boolean(options.skipBuildNumberLookup)
  const dryRun = Boolean(options.dryRun)

  if (skipBuildNumberLookup && requestedBuildNumber === undefined) {
    throw new Error("--skip-build-number-lookup requires an explicit --build-number <n>.")
  }

  const { config, configPath } = await loadMobileReleaseConfig(cwd, options.configPath)
  const channelConfig = getChannelConfig(config, channel)

  const mergedEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...channelConfig.env,
    ...options.env,
    MOBILE_RELEASE_CONFIG: configPath,
    MOBILE_RELEASE_CHANNEL: channel,
    MOBILE_SHARED_FASTLANE_HELPER: fastlaneHelperPath,
  }

  if (!options.allowDirty) {
    await assertCleanGitTree(cwd, runner)
  }

  for (const platform of platforms) {
    validatePlatformSigningEnv(platform, config, channelConfig, mergedEnv, {
      skipBuildNumberLookup,
    })
  }

  const gitMeta = await getGitMetadata(cwd, runner)
  const releaseOutputRoot = resolve(
    cwd,
    options.outputDir ?? config.outputDir ?? "build/releases",
    channel,
  )
  const manifestPath = resolve(
    cwd,
    options.manifestPath ?? resolve(releaseOutputRoot, DEFAULT_RELEASE_MANIFEST_FILE),
  )

  let iosArtifact: IosArtifactRecord | undefined
  let androidArtifact: AndroidArtifactRecord | undefined

  for (const platform of platforms) {
    let buildNumber: number

    if (skipBuildNumberLookup && requestedBuildNumber !== undefined) {
      buildNumber = requestedBuildNumber
    } else if (dryRun) {
      buildNumber = requestedBuildNumber ?? 1
      log(`[dry-run] bundle exec fastlane ${platform} lookup_build_number channel:${channel}`)
    } else {
      const lookupInvocation = resolveFastlaneInvocation(
        cwd,
        [platform, "lookup_build_number", `channel:${channel}`],
        mergedEnv,
      )
      const lookupResult = await runOrThrow(
        runner,
        lookupInvocation.command,
        lookupInvocation.args,
        { cwd, env: lookupInvocation.env, streamOutput: true },
      )
      const nextFromStore = parseNextBuildNumberOutput(lookupResult.stdout, platform)
      const storeLatest = nextFromStore - 1

      if (requestedBuildNumber !== undefined) {
        assertMonotonicBuildNumber(requestedBuildNumber, storeLatest, {
          platform,
          allowNonMonotonic: options.allowNonMonotonic,
        })
        buildNumber = requestedBuildNumber
      } else {
        buildNumber = nextFromStore
      }
    }

    if (!options.skipPrebuild) {
      const prebuildArgs = ["exec", "expo", "prebuild", "--clean", "--platform", platform]
      if (dryRun) {
        log(`[dry-run] pnpm ${prebuildArgs.join(" ")}`)
      } else {
        await runOrThrow(runner, "pnpm", prebuildArgs, {
          cwd,
          env: mergedEnv,
          streamOutput: true,
        })
      }
    }

    const platformOutputDir = resolve(releaseOutputRoot, platform)
    const platformEnv: NodeJS.ProcessEnv = {
      ...mergedEnv,
      MOBILE_RELEASE_BUILD_NUMBER: String(buildNumber),
      MOBILE_RELEASE_OUTPUT_DIR: platformOutputDir,
    }

    if (platform === "ios") {
      const iosCfg = channelConfig.ios
      if (!iosCfg) {
        throw new Error(`Channel "${channel}" is missing iOS configuration.`)
      }
      const outputName = iosCfg.outputName ?? `${iosCfg.scheme}.ipa`
      const ipaPath = resolve(platformOutputDir, outputName)
      const fastlaneArgs = [
        "ios",
        "build",
        `channel:${channel}`,
        `build_number:${buildNumber}`,
        `output_dir:${platformOutputDir}`,
        `output_name:${outputName}`,
      ]
      const buildInvocation = resolveFastlaneInvocation(cwd, fastlaneArgs, platformEnv)

      if (dryRun) {
        log(`[dry-run] ${buildInvocation.command} ${buildInvocation.args.join(" ")}`)
        iosArtifact = {
          path: toManifestArtifactPath(manifestPath, ipaPath),
          sha256: "0".repeat(64),
          sizeBytes: 0,
          bundleIdentifier: iosCfg.bundleIdentifier,
          buildNumber,
          exportMethod: iosCfg.exportMethod ?? "app-store",
          uploader: iosCfg.uploader ?? "pilot",
        }
      } else {
        await runOrThrow(runner, buildInvocation.command, buildInvocation.args, {
          cwd,
          env: buildInvocation.env,
          streamOutput: true,
        })
        const inspected = await inspectArtifactFile(ipaPath)
        iosArtifact = {
          path: toManifestArtifactPath(manifestPath, inspected.path),
          sha256: inspected.sha256,
          sizeBytes: inspected.sizeBytes,
          bundleIdentifier: iosCfg.bundleIdentifier,
          buildNumber,
          exportMethod: iosCfg.exportMethod ?? "app-store",
          uploader: iosCfg.uploader ?? "pilot",
        }
      }
    }

    if (platform === "android") {
      const androidCfg = channelConfig.android
      if (!androidCfg) {
        throw new Error(`Channel "${channel}" is missing Android configuration.`)
      }
      const expectedArtifactPath = resolveDefaultAndroidArtifactPath(cwd, config, channelConfig)
      const stagedArtifactPath = resolve(platformOutputDir, basename(expectedArtifactPath))
      const fastlaneArgs = ["android", "build", `channel:${channel}`, `build_number:${buildNumber}`]
      const buildInvocation = resolveFastlaneInvocation(cwd, fastlaneArgs, platformEnv)

      if (dryRun) {
        log(`[dry-run] ${buildInvocation.command} ${buildInvocation.args.join(" ")}`)
        androidArtifact = {
          path: toManifestArtifactPath(manifestPath, stagedArtifactPath),
          sha256: "0".repeat(64),
          sizeBytes: 0,
          applicationId: androidCfg.applicationId,
          versionCode: buildNumber,
          track: androidCfg.track ?? "internal",
        }
      } else {
        await runOrThrow(runner, buildInvocation.command, buildInvocation.args, {
          cwd,
          env: buildInvocation.env,
          streamOutput: true,
        })
        await inspectArtifactFile(expectedArtifactPath)
        if (resolve(expectedArtifactPath) !== stagedArtifactPath) {
          await mkdir(platformOutputDir, { recursive: true })
          await copyFile(expectedArtifactPath, stagedArtifactPath)
        }
        const inspected = await inspectArtifactFile(stagedArtifactPath)
        androidArtifact = {
          path: toManifestArtifactPath(manifestPath, inspected.path),
          sha256: inspected.sha256,
          sizeBytes: inspected.sizeBytes,
          applicationId: androidCfg.applicationId,
          versionCode: buildNumber,
          track: androidCfg.track ?? "internal",
        }
      }
    }
  }

  let preservedArtifacts: ReleaseManifest["artifacts"] = {}
  if (!dryRun && existsSync(manifestPath)) {
    try {
      const existing = await readReleaseManifest(manifestPath)
      if (existing.channel === channel && existing.gitCommitSha === gitMeta.commitSha) {
        preservedArtifacts = existing.artifacts
      }
    } catch {
      // Ignore corrupt or incompatible prior manifests when writing a fresh build.
    }
  }

  const manifest: ReleaseManifest = {
    schemaVersion: RELEASE_MANIFEST_SCHEMA_VERSION,
    appName: config.appName,
    channel,
    gitCommitSha: gitMeta.commitSha,
    gitBranch: gitMeta.branch,
    createdAt: now().toISOString(),
    artifacts: {
      ...preservedArtifacts,
      ...(iosArtifact ? { ios: iosArtifact } : {}),
      ...(androidArtifact ? { android: androidArtifact } : {}),
    },
  }

  if (!dryRun) {
    await writeReleaseManifest(manifestPath, manifest)
  }

  const summaryMarkdown = formatReleaseBuildSummary(manifest, dryRun)
  const summaryWritten = await appendStepSummary(summaryMarkdown, mergedEnv)

  return {
    manifest,
    manifestPath,
    summaryWritten,
    summaryMarkdown,
    dryRun,
  }
}
