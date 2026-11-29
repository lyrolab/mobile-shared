import { resolve } from "node:path"

import { createSpawnCommandRunner, runOrThrow } from "../runner.js"
import {
  runReleaseBuild,
  type ReleaseBuildDeps,
  type ReleaseBuildOptions,
  type ReleaseBuildResult,
} from "./build.js"
import type { IosUploader } from "./config.js"
import { runReleaseSubmit, type ReleaseSubmitResult } from "./submit.js"

export interface CombinedReleaseOptions extends ReleaseBuildOptions {
  iosUploader?: IosUploader
  androidTrack?: string
  changelog?: string
  /**
   * Optional verification command executed after build and before submit.
   * `release submit` re-verifies exact artifact SHA-256 afterwards, guaranteeing
   * that verification cannot rebuild or mutate the uploaded binary.
   */
  verifyCommand?: string
}

export interface CombinedReleaseResult {
  build: ReleaseBuildResult
  submit: ReleaseSubmitResult | null
}

export async function runRelease(
  options: CombinedReleaseOptions,
  deps: ReleaseBuildDeps = {},
): Promise<CombinedReleaseResult> {
  const build = await runReleaseBuild(options, deps)

  if (options.dryRun) {
    if (options.verifyCommand) {
      const log = deps.log ?? ((msg: string) => console.log(msg))
      log(`[dry-run] verify: ${options.verifyCommand}`)
    }
    return { build, submit: null }
  }

  if (options.verifyCommand) {
    const runner = deps.runner ?? createSpawnCommandRunner()
    const cwd = resolve(options.cwd ?? process.cwd())
    const env: NodeJS.ProcessEnv = {
      ...(deps.processEnv ?? process.env),
      ...options.env,
      MOBILE_RELEASE_CHANNEL: options.channel,
      MOBILE_RELEASE_MANIFEST: build.manifestPath,
    }
    await runOrThrow(runner, "sh", ["-c", options.verifyCommand], {
      cwd,
      env,
      streamOutput: true,
    })
  }

  const submit = await runReleaseSubmit(
    {
      channel: options.channel,
      platform: options.platform,
      configPath: options.configPath,
      manifestPath: build.manifestPath,
      iosUploader: options.iosUploader,
      androidTrack: options.androidTrack,
      changelog: options.changelog,
      env: options.env,
      dryRun: false,
      cwd: options.cwd,
    },
    deps,
  )

  return { build, submit }
}
