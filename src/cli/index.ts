import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

import { getFastlaneHelpersPath } from "../fastlane/index.js"
import {
  parseConcretePlatform,
  parseEnvEntries,
  parsePositiveInt,
  parseRolloutPercentage,
  parseTargetPlatform,
} from "./args.js"
import { runDevDevice, type DevDeviceDeps } from "./dev-device/index.js"
import { runOtaPublish, type OtaPublishDeps } from "./ota/publish.js"
import { runOtaRollback, type OtaRollbackDeps } from "./ota/rollback.js"
import { runReleaseBuild, type ReleaseBuildDeps } from "./release/build.js"
import type { IosUploader } from "./release/config.js"
import { runRelease } from "./release/run.js"
import { runReleaseSubmit, type ReleaseSubmitDeps } from "./release/submit.js"

export {
  parseEnvEntries,
  parsePositiveInt,
  parseRolloutPercentage,
  parseTargetPlatform,
} from "./args.js"
export type { ConcretePlatform, TargetPlatform } from "./args.js"
export {
  DEFAULT_DEV_DEVICE_CONFIG_FILE,
  loadDevDeviceConfig,
  runDevDevice,
  validateDevDeviceConfig,
} from "./dev-device/index.js"
export type {
  DevDeviceBackendConfig,
  DevDeviceBuildConfig,
  DevDeviceConfig,
  DevDeviceDeps,
  DevDeviceOptions,
} from "./dev-device/index.js"
export { assertCleanGitTree, getGitMetadata } from "./git.js"
export type { GitMetadata } from "./git.js"
export {
  DEFAULT_OTA_OUTPUT_DIR,
  DEFAULT_PACKAGE_RUNNER,
  EOAS_PACKAGE_SPEC,
  PINNED_EOAS_VERSION,
  XPREM_UPDATE_METADATA_FILE,
} from "./ota/constants.js"
export {
  formatOtaPublishSummary,
  formatOtaRollbackSummary,
  parseEoasOutput,
  readUpdateMetadata,
} from "./ota/metadata.js"
export type {
  FormatOtaPublishSummaryInput,
  ParsedEoasOutput,
  PlatformDeduplicationStats,
  PublishedUpdateMetadata,
} from "./ota/metadata.js"
export { buildEoasPublishArgs, resolveXpremToken, runOtaPublish } from "./ota/publish.js"
export type { OtaPublishDeps, OtaPublishOptions, OtaPublishResult } from "./ota/publish.js"
export { buildEoasRollbackArgs, runOtaRollback } from "./ota/rollback.js"
export type { OtaRollbackDeps, OtaRollbackOptions, OtaRollbackResult } from "./ota/rollback.js"
export {
  formatReleaseBuildSummary,
  parseNextBuildNumberOutput,
  resolveDefaultAndroidArtifactPath,
  runReleaseBuild,
} from "./release/build.js"
export type { ReleaseBuildDeps, ReleaseBuildOptions, ReleaseBuildResult } from "./release/build.js"
export {
  DEFAULT_RELEASE_CONFIG_FILE,
  defineMobileReleaseConfig,
  getChannelConfig,
  loadMobileReleaseConfig,
  validateMobileReleaseConfig,
} from "./release/config.js"
export type {
  AndroidChannelReleaseConfig,
  AndroidGlobalReleaseConfig,
  ChannelReleaseConfig,
  IosChannelReleaseConfig,
  IosExtensionReleaseConfig,
  IosGlobalReleaseConfig,
  IosUploader,
  MobileReleaseConfig,
} from "./release/config.js"
export { resolveFastlaneInvocation } from "./release/fastlane-cmd.js"
export type { ResolvedFastlaneInvocation } from "./release/fastlane-cmd.js"
export {
  assertManifestReadyForSubmit,
  assertMonotonicBuildNumber,
  ReleaseGuardError,
} from "./release/guards.js"
export {
  computeFileSha256,
  DEFAULT_RELEASE_MANIFEST_FILE,
  inspectArtifactFile,
  readReleaseManifest,
  RELEASE_MANIFEST_SCHEMA_VERSION,
  resolveArtifactPath,
  toManifestArtifactPath,
  writeReleaseManifest,
} from "./release/manifest.js"
export type {
  AndroidArtifactRecord,
  IosArtifactRecord,
  ReleaseManifest,
} from "./release/manifest.js"
export { runRelease } from "./release/run.js"
export type { CombinedReleaseOptions, CombinedReleaseResult } from "./release/run.js"
export { formatReleaseSubmitSummary, runReleaseSubmit } from "./release/submit.js"
export type {
  ReleaseSubmitDeps,
  ReleaseSubmitOptions,
  ReleaseSubmitResult,
} from "./release/submit.js"
export { CommandExecutionError, createSpawnCommandRunner, runOrThrow } from "./runner.js"
export type { CommandRunner, RunCommandOptions, RunCommandResult } from "./runner.js"
export { appendStepSummary } from "./summary.js"

const currentDir = dirname(fileURLToPath(import.meta.url))

export function getPackageVersion(): string {
  const pkgPath = resolve(currentDir, "..", "..", "package.json")
  const raw = readFileSync(pkgPath, "utf8")
  const parsed = JSON.parse(raw) as { version?: string }
  return parsed.version ?? "0.0.0"
}

export const CLI_HELP_TEXT = `mobile-shared - Product-agnostic Expo + xprem + Fastlane CLI

Usage:
  mobile-shared ota publish --branch <name> [options]
  mobile-shared ota rollback --branch <name> [options]
  mobile-shared release build --channel <name> [options]
  mobile-shared release submit --channel <name> [options]
  mobile-shared release --channel <name> [options]
  mobile-shared dev-device [options]
  mobile-shared fastlane path

OTA publish options:
  --branch <name>              Required xprem branch name
  --channel <name>             Optional xprem channel name
  --platform <all|ios|android> Target platform (default: all)
  --rollout-percentage <1-99>  Progressive rollout percentage
  --server-url <url>           Override updates.url from Expo config
  --output-dir <dir>           Export directory (default: dist)
  --message <text>             Update message override
  --upload-rate <number>       Asset upload rate limit (req/sec)
  --package-runner <cmd>       Expo CLI runner (default: "pnpm exec")
  --env <KEY=VALUE>            Extra env var for Expo config (repeatable)
  --sentry                     Upload Hermes sourcemaps to Sentry after publish
  --allow-dirty                Skip clean git working tree guard
  --dry-run                    Print commands without executing
  --cwd <dir>                  Working directory

OTA rollback options:
  --branch <name>              Required xprem branch name
  --platform <all|ios|android> Target platform (default: all)
  --server-url <url>           Override updates.url from Expo config
  --env <KEY=VALUE>            Extra env var (repeatable)
  --dry-run                    Print commands without executing
  --cwd <dir>                  Working directory

Release options (build / submit / combined):
  --channel, --profile <name>  Required release channel/profile defined in mobile-release.config.json
  --platform <all|ios|android> Target platform (default: all)
  --config <path>              Path to mobile-release.config.json
  --manifest <path>            Path to release-manifest.json
  --output-dir <dir>           Release artifact output directory (build)
  --build-number <int>         Explicit build number / versionCode (build)
  --skip-prebuild              Skip expo prebuild --clean (build)
  --skip-build-number-lookup   Skip store build-number API lookup (build, requires --build-number)
  --allow-dirty                Skip clean git working tree guard (build)
  --allow-non-monotonic        Allow build number <= store latest (build)
  --ios-uploader <pilot|altool> Override iOS uploader (submit / combined)
  --android-track <track>      Override Google Play track (submit / combined)
  --expected-commit <sha>      Require manifest gitCommitSha to match commit SHA (submit)
  --changelog <text>           Release changelog (submit / combined)
  --verify-command <cmd>       Shell command run between build and submit (combined only)
  --env <KEY=VALUE>            Extra env var (repeatable)
  --dry-run                    Print commands without executing
  --cwd <dir>                  Working directory

Dev device options:
  --platform <ios|android>     Single platform to run (default: ios)
  --device <model>             Device model (default: chosen by the lease service)
  --os <version>               OS version / API level
  --artifact <path|url>        Install a development client built elsewhere
  --release                    Release the devices of this checkout and exit
                               (both platforms unless --platform is given)
  --config <path>              Path to dev-device.config.json
  --cwd <dir>                  App directory

Global options:
  -h, --help                   Show help
  -v, --version                Print CLI version
`

export type CliDeps = OtaPublishDeps &
  OtaRollbackDeps &
  ReleaseBuildDeps &
  ReleaseSubmitDeps &
  DevDeviceDeps

function parseIosUploader(value: string | undefined): IosUploader | undefined {
  if (value === undefined) {
    return undefined
  }
  if (value === "pilot" || value === "altool") {
    return value
  }
  throw new Error(`Invalid --ios-uploader "${value}". Expected "pilot" or "altool".`)
}

export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const log = deps.log ?? ((msg: string) => console.log(msg))

  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    log(CLI_HELP_TEXT)
    return 0
  }

  if (argv[0] === "-v" || argv[0] === "--version") {
    log(getPackageVersion())
    return 0
  }

  const [group, subcommand, ...rest] = argv

  if (group === "fastlane" && subcommand === "path") {
    log(getFastlaneHelpersPath())
    return 0
  }

  if (group === "dev-device") {
    const { values } = parseArgs({
      args: argv.slice(1),
      strict: true,
      options: {
        platform: { type: "string" },
        device: { type: "string" },
        os: { type: "string" },
        artifact: { type: "string" },
        release: { type: "boolean", default: false },
        config: { type: "string" },
        cwd: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    })

    if (values.help) {
      log(CLI_HELP_TEXT)
      return 0
    }

    await runDevDevice(
      {
        platform: parseConcretePlatform(values.platform),
        device: values.device,
        os: values.os,
        artifact: values.artifact,
        release: values.release,
        configPath: values.config,
        cwd: values.cwd,
      },
      deps,
    )
    return 0
  }

  if (group === "ota" && subcommand === "publish") {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      options: {
        branch: { type: "string" },
        channel: { type: "string" },
        platform: { type: "string" },
        "rollout-percentage": { type: "string" },
        "server-url": { type: "string" },
        "output-dir": { type: "string" },
        message: { type: "string" },
        "upload-rate": { type: "string" },
        "package-runner": { type: "string" },
        env: { type: "string", multiple: true },
        sentry: { type: "boolean", default: false },
        "allow-dirty": { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        cwd: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    })

    if (values.help) {
      log(CLI_HELP_TEXT)
      return 0
    }

    await runOtaPublish(
      {
        branch: values.branch ?? "",
        channel: values.channel,
        platform: parseTargetPlatform(values.platform),
        rolloutPercentage: parseRolloutPercentage(values["rollout-percentage"]),
        serverUrl: values["server-url"],
        outputDir: values["output-dir"],
        message: values.message,
        uploadRate: values["upload-rate"] !== undefined ? Number(values["upload-rate"]) : undefined,
        packageRunner: values["package-runner"],
        env: parseEnvEntries(values.env),
        sentryEnabled: values.sentry,
        allowDirty: values["allow-dirty"],
        dryRun: values["dry-run"],
        cwd: values.cwd,
      },
      deps,
    )
    return 0
  }

  if (group === "ota" && subcommand === "rollback") {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      options: {
        branch: { type: "string" },
        platform: { type: "string" },
        "server-url": { type: "string" },
        env: { type: "string", multiple: true },
        "dry-run": { type: "boolean", default: false },
        cwd: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    })

    if (values.help) {
      log(CLI_HELP_TEXT)
      return 0
    }

    await runOtaRollback(
      {
        branch: values.branch ?? "",
        platform: parseTargetPlatform(values.platform),
        serverUrl: values["server-url"],
        env: parseEnvEntries(values.env),
        dryRun: values["dry-run"],
        cwd: values.cwd,
      },
      deps,
    )
    return 0
  }

  if (group === "release") {
    const isBuild = subcommand === "build"
    const isSubmit = subcommand === "submit"
    const flagArgs =
      isBuild || isSubmit ? rest : [subcommand, ...rest].filter((v): v is string => v !== undefined)

    if (isBuild) {
      const { values } = parseArgs({
        args: flagArgs,
        strict: true,
        options: {
          channel: { type: "string" },
          profile: { type: "string" },
          platform: { type: "string" },
          config: { type: "string" },
          manifest: { type: "string" },
          "output-dir": { type: "string" },
          "build-number": { type: "string" },
          "skip-prebuild": { type: "boolean", default: false },
          "skip-build-number-lookup": { type: "boolean", default: false },
          "allow-dirty": { type: "boolean", default: false },
          "allow-non-monotonic": { type: "boolean", default: false },
          env: { type: "string", multiple: true },
          "dry-run": { type: "boolean", default: false },
          cwd: { type: "string" },
          help: { type: "boolean", short: "h", default: false },
        },
      })

      if (values.help) {
        log(CLI_HELP_TEXT)
        return 0
      }

      await runReleaseBuild(
        {
          channel: values.channel ?? values.profile ?? "",
          platform: parseTargetPlatform(values.platform),
          configPath: values.config,
          manifestPath: values.manifest,
          outputDir: values["output-dir"],
          buildNumber: parsePositiveInt(values["build-number"], "--build-number"),
          skipPrebuild: values["skip-prebuild"],
          skipBuildNumberLookup: values["skip-build-number-lookup"],
          allowDirty: values["allow-dirty"],
          allowNonMonotonic: values["allow-non-monotonic"],
          env: parseEnvEntries(values.env),
          dryRun: values["dry-run"],
          cwd: values.cwd,
        },
        deps,
      )
      return 0
    }

    if (isSubmit) {
      const { values } = parseArgs({
        args: flagArgs,
        strict: true,
        options: {
          channel: { type: "string" },
          profile: { type: "string" },
          platform: { type: "string" },
          config: { type: "string" },
          manifest: { type: "string" },
          "expected-commit": { type: "string" },
          "ios-uploader": { type: "string" },
          "android-track": { type: "string" },
          changelog: { type: "string" },
          env: { type: "string", multiple: true },
          "dry-run": { type: "boolean", default: false },
          cwd: { type: "string" },
          help: { type: "boolean", short: "h", default: false },
        },
      })

      if (values.help) {
        log(CLI_HELP_TEXT)
        return 0
      }

      await runReleaseSubmit(
        {
          channel: values.channel ?? values.profile ?? "",
          platform: parseTargetPlatform(values.platform),
          configPath: values.config,
          manifestPath: values.manifest,
          expectedCommitSha: values["expected-commit"],
          iosUploader: parseIosUploader(values["ios-uploader"]),
          androidTrack: values["android-track"],
          changelog: values.changelog,
          env: parseEnvEntries(values.env),
          dryRun: values["dry-run"],
          cwd: values.cwd,
        },
        deps,
      )
      return 0
    }

    // Combined `mobile-shared release --channel <name> ...`
    const { values } = parseArgs({
      args: flagArgs,
      strict: true,
      options: {
        channel: { type: "string" },
        profile: { type: "string" },
        platform: { type: "string" },
        config: { type: "string" },
        manifest: { type: "string" },
        "output-dir": { type: "string" },
        "build-number": { type: "string" },
        "skip-prebuild": { type: "boolean", default: false },
        "skip-build-number-lookup": { type: "boolean", default: false },
        "allow-dirty": { type: "boolean", default: false },
        "allow-non-monotonic": { type: "boolean", default: false },
        "ios-uploader": { type: "string" },
        "android-track": { type: "string" },
        changelog: { type: "string" },
        "verify-command": { type: "string" },
        env: { type: "string", multiple: true },
        "dry-run": { type: "boolean", default: false },
        cwd: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    })

    if (values.help) {
      log(CLI_HELP_TEXT)
      return 0
    }

    await runRelease(
      {
        channel: values.channel ?? values.profile ?? "",
        platform: parseTargetPlatform(values.platform),
        configPath: values.config,
        manifestPath: values.manifest,
        outputDir: values["output-dir"],
        buildNumber: parsePositiveInt(values["build-number"], "--build-number"),
        skipPrebuild: values["skip-prebuild"],
        skipBuildNumberLookup: values["skip-build-number-lookup"],
        allowDirty: values["allow-dirty"],
        allowNonMonotonic: values["allow-non-monotonic"],
        iosUploader: parseIosUploader(values["ios-uploader"]),
        androidTrack: values["android-track"],
        changelog: values.changelog,
        verifyCommand: values["verify-command"],
        env: parseEnvEntries(values.env),
        dryRun: values["dry-run"],
        cwd: values.cwd,
      },
      deps,
    )
    return 0
  }

  throw new Error(`Unknown command "${argv.join(" ")}". Run "mobile-shared --help" for usage.`)
}
