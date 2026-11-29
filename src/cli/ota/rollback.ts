import { resolve } from "node:path"

import { parseTargetPlatform, type TargetPlatform } from "../args.js"
import { createSpawnCommandRunner, runOrThrow, type CommandRunner } from "../runner.js"
import { appendStepSummary } from "../summary.js"
import { EOAS_PACKAGE_SPEC } from "./constants.js"
import { formatOtaRollbackSummary } from "./metadata.js"
import { resolveXpremToken } from "./publish.js"

export interface OtaRollbackOptions {
  branch: string
  platform?: TargetPlatform
  serverUrl?: string
  env?: Record<string, string>
  dryRun?: boolean
  cwd?: string
}

export interface OtaRollbackDeps {
  runner?: CommandRunner
  processEnv?: NodeJS.ProcessEnv
  log?: (message: string) => void
}

export interface OtaRollbackResult {
  branch: string
  platform: TargetPlatform
  serverUrl?: string
  summaryWritten: boolean
  summaryMarkdown: string
  dryRun: boolean
}

export function buildEoasRollbackArgs(options: {
  branch: string
  platform: TargetPlatform
  serverUrl?: string
}): string[] {
  const args = [
    "dlx",
    EOAS_PACKAGE_SPEC,
    "rollback",
    "--branch",
    options.branch,
    "--platform",
    options.platform,
    "--nonInteractive",
  ]

  if (options.serverUrl) {
    args.push("--serverUrl", options.serverUrl)
  }

  return args
}

export async function runOtaRollback(
  options: OtaRollbackOptions,
  deps: OtaRollbackDeps = {},
): Promise<OtaRollbackResult> {
  const runner = deps.runner ?? createSpawnCommandRunner()
  const baseEnv = deps.processEnv ?? process.env
  const log = deps.log ?? ((msg: string) => console.log(msg))

  const branch = options.branch?.trim()
  if (!branch) {
    throw new Error("Missing required --branch for OTA rollback.")
  }

  const platform = parseTargetPlatform(options.platform)
  const serverUrl = options.serverUrl?.trim() || undefined
  const cwd = resolve(options.cwd ?? process.cwd())
  const dryRun = Boolean(options.dryRun)

  const mergedEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...options.env,
  }

  const xpremToken = resolveXpremToken(mergedEnv)
  mergedEnv.EOO_TOKEN = xpremToken

  const args = buildEoasRollbackArgs({ branch, platform, serverUrl })

  if (dryRun) {
    log(`[dry-run] pnpm ${args.join(" ")}`)
  } else {
    await runOrThrow(runner, "pnpm", args, {
      cwd,
      env: mergedEnv,
      streamOutput: true,
    })
  }

  const summaryMarkdown = formatOtaRollbackSummary({
    branch,
    platform,
    serverUrl,
    dryRun,
  })
  const summaryWritten = await appendStepSummary(summaryMarkdown, mergedEnv)

  return {
    branch,
    platform,
    serverUrl,
    summaryWritten,
    summaryMarkdown,
    dryRun,
  }
}
