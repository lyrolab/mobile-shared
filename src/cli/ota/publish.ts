import { resolve } from "node:path"

import { parseRolloutPercentage, parseTargetPlatform, type TargetPlatform } from "../args.js"
import { assertCleanGitTree } from "../git.js"
import { createSpawnCommandRunner, runOrThrow, type CommandRunner } from "../runner.js"
import { appendStepSummary } from "../summary.js"
import { DEFAULT_OTA_OUTPUT_DIR, DEFAULT_PACKAGE_RUNNER, EOAS_PACKAGE_SPEC } from "./constants.js"
import {
  formatOtaPublishSummary,
  parseEoasOutput,
  readUpdateMetadata,
  type PlatformDeduplicationStats,
  type PublishedUpdateMetadata,
} from "./metadata.js"

export interface OtaPublishOptions {
  branch: string
  channel?: string
  platform?: TargetPlatform
  rolloutPercentage?: number
  serverUrl?: string
  outputDir?: string
  message?: string
  uploadRate?: number
  packageRunner?: string
  env?: Record<string, string>
  sentryEnabled?: boolean
  sentryCommand?: string[]
  allowDirty?: boolean
  dryRun?: boolean
  cwd?: string
}

export interface OtaPublishDeps {
  runner?: CommandRunner
  processEnv?: NodeJS.ProcessEnv
  log?: (message: string) => void
}

export interface OtaPublishResult {
  branch: string
  channel?: string
  platform: TargetPlatform
  outputDir: string
  updates: PublishedUpdateMetadata[]
  deduplication: PlatformDeduplicationStats[]
  unchangedPlatforms: string[]
  sentryUploaded: boolean
  summaryWritten: boolean
  summaryMarkdown: string
  dryRun: boolean
}

export function resolveXpremToken(env: NodeJS.ProcessEnv): string {
  const token = env.EOO_TOKEN?.trim() || env.XPREM_TOKEN?.trim()
  if (!token) {
    throw new Error(
      "Missing xprem authentication token. Set XPREM_TOKEN or EOO_TOKEN (eoas control-plane CLI token).",
    )
  }
  return token
}

export function buildEoasPublishArgs(options: {
  branch: string
  channel?: string
  platform: TargetPlatform
  rolloutPercentage?: number
  serverUrl?: string
  outputDir: string
  message?: string
  uploadRate?: number
  packageRunner: string
}): string[] {
  const args = [
    "dlx",
    EOAS_PACKAGE_SPEC,
    "publish",
    "--branch",
    options.branch,
    "--platform",
    options.platform,
    "--outputDir",
    options.outputDir,
    "--packageRunner",
    options.packageRunner,
    "--nonInteractive",
    "--emitMetadata",
  ]

  if (options.channel) {
    args.push("--channel", options.channel)
  }
  if (options.rolloutPercentage !== undefined) {
    args.push("--rollout-percentage", String(options.rolloutPercentage))
  }
  if (options.serverUrl) {
    args.push("--serverUrl", options.serverUrl)
  }
  if (options.message) {
    args.push("--message", options.message)
  }
  if (options.uploadRate !== undefined) {
    args.push("--upload-rate", String(options.uploadRate))
  }

  return args
}

export async function runOtaPublish(
  options: OtaPublishOptions,
  deps: OtaPublishDeps = {},
): Promise<OtaPublishResult> {
  const runner = deps.runner ?? createSpawnCommandRunner()
  const baseEnv = deps.processEnv ?? process.env
  const log = deps.log ?? ((msg: string) => console.log(msg))

  const branch = options.branch?.trim()
  if (!branch) {
    throw new Error("Missing required --branch for OTA publish.")
  }

  const platform = parseTargetPlatform(options.platform)
  const rolloutPercentage = parseRolloutPercentage(options.rolloutPercentage)
  const cwd = resolve(options.cwd ?? process.cwd())
  const outputDir = options.outputDir?.trim() || DEFAULT_OTA_OUTPUT_DIR
  const packageRunner = options.packageRunner?.trim() || DEFAULT_PACKAGE_RUNNER
  const sentryEnabled = Boolean(options.sentryEnabled)
  const dryRun = Boolean(options.dryRun)

  if (
    options.uploadRate !== undefined &&
    (!Number.isFinite(options.uploadRate) || options.uploadRate <= 0)
  ) {
    throw new Error(`Invalid --upload-rate "${options.uploadRate}". Must be a positive number.`)
  }

  const mergedEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...options.env,
  }

  const xpremToken = resolveXpremToken(mergedEnv)
  mergedEnv.EOO_TOKEN = xpremToken

  if (sentryEnabled && !mergedEnv.SENTRY_AUTH_TOKEN?.trim()) {
    throw new Error(
      "Sentry sourcemap upload is enabled (--sentry), but SENTRY_AUTH_TOKEN is not set.",
    )
  }

  if (!options.allowDirty) {
    await assertCleanGitTree(cwd, runner)
  }

  const eoasArgs = buildEoasPublishArgs({
    branch,
    channel: options.channel?.trim() || undefined,
    platform,
    rolloutPercentage,
    serverUrl: options.serverUrl?.trim() || undefined,
    outputDir,
    message: options.message?.trim() || undefined,
    uploadRate: options.uploadRate,
    packageRunner,
  })

  let updates: PublishedUpdateMetadata[] = []
  let deduplication: PlatformDeduplicationStats[] = []
  let unchangedPlatforms: string[] = []
  let sentryUploaded = false

  if (dryRun) {
    log(`[dry-run] pnpm ${eoasArgs.join(" ")}`)
    if (sentryEnabled) {
      log(`[dry-run] pnpm exec sentry-expo-upload-sourcemaps ${outputDir}`)
    }
  } else {
    const result = await runOrThrow(runner, "pnpm", eoasArgs, {
      cwd,
      env: mergedEnv,
      streamOutput: true,
    })

    const parsedOutput = parseEoasOutput(`${result.stdout}\n${result.stderr}`)
    deduplication = parsedOutput.deduplication
    unchangedPlatforms = parsedOutput.unchangedPlatforms

    const resolvedOutputDir = resolve(cwd, outputDir)
    updates = await readUpdateMetadata(resolvedOutputDir)

    const shouldUploadSourcemaps =
      sentryEnabled &&
      !parsedOutput.allUnchanged &&
      (updates.length > 0 || deduplication.length > 0)

    if (shouldUploadSourcemaps) {
      if (options.sentryCommand && options.sentryCommand.length > 0) {
        const [cmd, ...cmdArgs] = options.sentryCommand
        if (cmd) {
          await runOrThrow(runner, cmd, cmdArgs, {
            cwd,
            env: mergedEnv,
            streamOutput: true,
          })
        }
      } else {
        await runOrThrow(runner, "pnpm", ["exec", "sentry-expo-upload-sourcemaps", outputDir], {
          cwd,
          env: mergedEnv,
          streamOutput: true,
        })
      }
      sentryUploaded = true
    }
  }

  const summaryMarkdown = formatOtaPublishSummary({
    branch,
    channel: options.channel?.trim() || undefined,
    platform,
    rolloutPercentage,
    updates,
    deduplication,
    unchangedPlatforms,
    sentryEnabled,
    sentryUploaded,
    dryRun,
  })

  const summaryWritten = await appendStepSummary(summaryMarkdown, mergedEnv)

  return {
    branch,
    channel: options.channel?.trim() || undefined,
    platform,
    outputDir,
    updates,
    deduplication,
    unchangedPlatforms,
    sentryUploaded,
    summaryWritten,
    summaryMarkdown,
    dryRun,
  }
}
