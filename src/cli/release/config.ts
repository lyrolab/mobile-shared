import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"

export const DEFAULT_RELEASE_CONFIG_FILE = "mobile-release.config.json"

export type IosUploader = "pilot" | "altool"

export interface IosGlobalReleaseConfig {
  matchGitUrl?: string
  matchGitBranch?: string
  teamId?: string
}

export interface AndroidGlobalReleaseConfig {
  projectDir?: string
  keystorePathEnv?: string
  keystorePasswordEnv?: string
  keyAliasEnv?: string
  keyPasswordEnv?: string
  serviceAccountJsonPathEnv?: string
}

export interface IosExtensionReleaseConfig {
  target: string
  bundleIdentifier: string
}

export interface IosChannelReleaseConfig {
  bundleIdentifier: string
  scheme: string
  workspace: string
  xcodeproj?: string
  matchType?: "appstore" | "adhoc" | "development" | "enterprise"
  exportMethod?: "app-store" | "ad-hoc" | "development" | "enterprise"
  uploader?: IosUploader
  waitForProcessing?: boolean
  testflightGroups?: string[]
  outputName?: string
  extensions?: IosExtensionReleaseConfig[]
}

export interface AndroidChannelReleaseConfig {
  applicationId: string
  gradleTask?: string
  artifactPath?: string
  track?: string
  releaseStatus?: "completed" | "draft" | "halted" | "inProgress"
}

export interface ChannelReleaseConfig {
  env?: Record<string, string>
  ios?: IosChannelReleaseConfig
  android?: AndroidChannelReleaseConfig
}

export interface MobileReleaseConfig {
  appName: string
  outputDir?: string
  ios?: IosGlobalReleaseConfig
  android?: AndroidGlobalReleaseConfig
  channels: Record<string, ChannelReleaseConfig>
}

export function defineMobileReleaseConfig(config: MobileReleaseConfig): MobileReleaseConfig {
  return validateMobileReleaseConfig(config)
}

function assertNonEmptyString(value: unknown, fieldPath: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid mobile release config: "${fieldPath}" must be a non-empty string.`)
  }
  return value.trim()
}

export function validateMobileReleaseConfig(raw: unknown): MobileReleaseConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Invalid mobile release config: expected a JSON object.")
  }

  const record = raw as Record<string, unknown>

  if ("eas" in record || "expoProjectId" in record) {
    throw new Error(
      'Invalid mobile release config: EAS / expo.dev cloud fields ("eas", "expoProjectId") are not supported. Use local prebuild + Fastlane configuration.',
    )
  }

  const appName = assertNonEmptyString(record.appName, "appName")

  if (
    typeof record.channels !== "object" ||
    record.channels === null ||
    Array.isArray(record.channels)
  ) {
    throw new Error('Invalid mobile release config: "channels" must be a non-empty object.')
  }

  const rawChannels = record.channels as Record<string, unknown>
  const channelNames = Object.keys(rawChannels)
  if (channelNames.length === 0) {
    throw new Error('Invalid mobile release config: "channels" must define at least one channel.')
  }

  const channels: Record<string, ChannelReleaseConfig> = {}

  for (const name of channelNames) {
    const rawChannel = rawChannels[name]
    if (typeof rawChannel !== "object" || rawChannel === null || Array.isArray(rawChannel)) {
      throw new Error(`Invalid mobile release config: "channels.${name}" must be an object.`)
    }
    const ch = rawChannel as Record<string, unknown>
    const parsedChannel: ChannelReleaseConfig = {}

    if (ch.env !== undefined) {
      if (typeof ch.env !== "object" || ch.env === null || Array.isArray(ch.env)) {
        throw new Error(`Invalid mobile release config: "channels.${name}.env" must be an object.`)
      }
      const envObj: Record<string, string> = {}
      for (const [k, v] of Object.entries(ch.env as Record<string, unknown>)) {
        if (typeof v !== "string") {
          throw new Error(
            `Invalid mobile release config: "channels.${name}.env.${k}" must be a string.`,
          )
        }
        envObj[k] = v
      }
      parsedChannel.env = envObj
    }

    if (ch.ios !== undefined) {
      if (typeof ch.ios !== "object" || ch.ios === null || Array.isArray(ch.ios)) {
        throw new Error(`Invalid mobile release config: "channels.${name}.ios" must be an object.`)
      }
      const iosRaw = ch.ios as Record<string, unknown>
      const uploader = iosRaw.uploader ?? "pilot"
      if (uploader !== "pilot" && uploader !== "altool") {
        throw new Error(
          `Invalid mobile release config: "channels.${name}.ios.uploader" must be "pilot" or "altool".`,
        )
      }
      if (iosRaw.waitForProcessing !== undefined && typeof iosRaw.waitForProcessing !== "boolean") {
        throw new Error(
          `Invalid mobile release config: "channels.${name}.ios.waitForProcessing" must be a boolean.`,
        )
      }
      const bundleIdentifier = assertNonEmptyString(
        iosRaw.bundleIdentifier,
        `channels.${name}.ios.bundleIdentifier`,
      )
      let extensions: IosExtensionReleaseConfig[] | undefined
      if (iosRaw.extensions !== undefined) {
        if (!Array.isArray(iosRaw.extensions)) {
          throw new Error(
            `Invalid mobile release config: "channels.${name}.ios.extensions" must be an array.`,
          )
        }
        const seenTargets = new Set<string>()
        const seenBundleIds = new Set<string>([bundleIdentifier])
        extensions = iosRaw.extensions.map((entry, i) => {
          if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
            throw new Error(
              `Invalid mobile release config: "channels.${name}.ios.extensions[${i}]" must be an object.`,
            )
          }
          const ext = entry as Record<string, unknown>
          const target = assertNonEmptyString(
            ext.target,
            `channels.${name}.ios.extensions[${i}].target`,
          )
          const extBundleId = assertNonEmptyString(
            ext.bundleIdentifier,
            `channels.${name}.ios.extensions[${i}].bundleIdentifier`,
          )
          if (seenTargets.has(target)) {
            throw new Error(
              `Invalid mobile release config: duplicate iOS extension target "${target}" in "channels.${name}.ios.extensions".`,
            )
          }
          if (seenBundleIds.has(extBundleId)) {
            throw new Error(
              `Invalid mobile release config: duplicate iOS bundleIdentifier "${extBundleId}" in "channels.${name}.ios.extensions".`,
            )
          }
          seenTargets.add(target)
          seenBundleIds.add(extBundleId)
          return { target, bundleIdentifier: extBundleId }
        })
      }
      parsedChannel.ios = {
        bundleIdentifier,
        scheme: assertNonEmptyString(iosRaw.scheme, `channels.${name}.ios.scheme`),
        workspace: assertNonEmptyString(iosRaw.workspace, `channels.${name}.ios.workspace`),
        xcodeproj:
          typeof iosRaw.xcodeproj === "string" && iosRaw.xcodeproj.trim()
            ? iosRaw.xcodeproj.trim()
            : undefined,
        matchType:
          (iosRaw.matchType as IosChannelReleaseConfig["matchType"] | undefined) ?? "appstore",
        exportMethod:
          (iosRaw.exportMethod as IosChannelReleaseConfig["exportMethod"] | undefined) ??
          "app-store",
        uploader,
        waitForProcessing: iosRaw.waitForProcessing,
        testflightGroups: Array.isArray(iosRaw.testflightGroups)
          ? iosRaw.testflightGroups.map((g, i) =>
              assertNonEmptyString(g, `channels.${name}.ios.testflightGroups[${i}]`),
            )
          : undefined,
        outputName:
          typeof iosRaw.outputName === "string" && iosRaw.outputName.trim()
            ? iosRaw.outputName.trim()
            : undefined,
        extensions,
      }
    }

    if (ch.android !== undefined) {
      if (typeof ch.android !== "object" || ch.android === null || Array.isArray(ch.android)) {
        throw new Error(
          `Invalid mobile release config: "channels.${name}.android" must be an object.`,
        )
      }
      const androidRaw = ch.android as Record<string, unknown>
      parsedChannel.android = {
        applicationId: assertNonEmptyString(
          androidRaw.applicationId,
          `channels.${name}.android.applicationId`,
        ),
        gradleTask:
          typeof androidRaw.gradleTask === "string" && androidRaw.gradleTask.trim()
            ? androidRaw.gradleTask.trim()
            : "bundleRelease",
        artifactPath:
          typeof androidRaw.artifactPath === "string" && androidRaw.artifactPath.trim()
            ? androidRaw.artifactPath.trim()
            : undefined,
        track:
          typeof androidRaw.track === "string" && androidRaw.track.trim()
            ? androidRaw.track.trim()
            : "internal",
        releaseStatus:
          (androidRaw.releaseStatus as AndroidChannelReleaseConfig["releaseStatus"] | undefined) ??
          "completed",
      }
    }

    if (!parsedChannel.ios && !parsedChannel.android) {
      throw new Error(
        `Invalid mobile release config: "channels.${name}" must configure at least one platform ("ios" or "android").`,
      )
    }

    channels[name] = parsedChannel
  }

  return {
    appName,
    outputDir:
      typeof record.outputDir === "string" && record.outputDir.trim()
        ? record.outputDir.trim()
        : "build/releases",
    ios: record.ios as IosGlobalReleaseConfig | undefined,
    android: record.android as AndroidGlobalReleaseConfig | undefined,
    channels,
  }
}

export async function loadMobileReleaseConfig(
  cwd: string,
  configPath?: string,
): Promise<{ config: MobileReleaseConfig; configPath: string }> {
  const resolvedPath = resolve(cwd, configPath ?? DEFAULT_RELEASE_CONFIG_FILE)
  if (!existsSync(resolvedPath)) {
    throw new Error(
      `Mobile release config not found at "${resolvedPath}". Pass --config <path> or create ${DEFAULT_RELEASE_CONFIG_FILE}.`,
    )
  }

  const raw = await readFile(resolvedPath, "utf8")
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(
      `Failed to parse mobile release config "${resolvedPath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }

  return {
    config: validateMobileReleaseConfig(parsed),
    configPath: resolvedPath,
  }
}

export function getChannelConfig(
  config: MobileReleaseConfig,
  channel: string,
): ChannelReleaseConfig {
  const entry = config.channels[channel]
  if (!entry) {
    const available = Object.keys(config.channels).join(", ")
    throw new Error(`Unknown release channel "${channel}". Available channels: ${available}.`)
  }
  return entry
}
