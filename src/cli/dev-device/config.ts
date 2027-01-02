import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

import type { ConcretePlatform } from "../args.js"

export const DEFAULT_DEV_DEVICE_CONFIG_FILE = "dev-device.config.json"

export interface DevDeviceBuildConfig {
  /** Workflow file dispatched with the inputs `platform` and `fingerprint`. */
  workflow: string
  /** Paths, from the repository root, that must be committed before a build. */
  sourcePaths: string[]
  /** Branch a build is never dispatched from. Default: "main". */
  defaultBranch: string
  /** Command that receives `origin HEAD:<branch>`, run from the repository root. Default: ["git", "push"]. */
  pushCommand: string[]
}

export interface DevDeviceBackendConfig {
  /** JSON file, from the repository root, that exists while a local backend runs. */
  runtimeFile: string
  /** Dot path of the backend port in the runtime file. */
  portPath: string
  /** Dot path of the public origin. When present, requests reach the backend with its host. */
  originPath?: string
  /** Extra environment for Metro. `{apiPort}` is the port the device calls. */
  env: Record<string, string>
  /** Fixed ports of services that several checkouts share. */
  sharedPorts: number[]
}

export interface DevDeviceConfig {
  /** `slug` of the Expo config: names the sessions, the cache and the `exp+<slug>` scheme. */
  slug: string
  appId: Record<ConcretePlatform, string>
  /** Environment of the Expo commands (fingerprint and Metro). */
  env: Record<string, string>
  /** Where built clients are served: a URL, or a path on the lease service. Default: "dev-clients". */
  artifactsUrl: string
  build?: DevDeviceBuildConfig
  backend?: DevDeviceBackendConfig
}

type RawObject = Record<string, unknown>

function invalid(field: string, expectation: string): Error {
  return new Error(`Invalid dev-device config: "${field}" must be ${expectation}.`)
}

function asObject(value: unknown, field: string): RawObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid(field, "an object")
  }
  return value as RawObject
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw invalid(field, "a non-empty string")
  }
  return value.trim()
}

function asStringList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid(field, "a non-empty array of strings")
  }
  return value.map((entry, index) => asString(entry, `${field}[${index}]`))
}

function asEnv(value: unknown, field: string): Record<string, string> {
  const env = asObject(value ?? {}, field)
  for (const [name, entry] of Object.entries(env)) {
    if (typeof entry !== "string") throw invalid(`${field}.${name}`, "a string")
  }
  return env as Record<string, string>
}

function asPorts(value: unknown, field: string): number[] {
  if (!Array.isArray(value)) throw invalid(field, "an array of ports")
  return value.map((port: unknown, index) => {
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) {
      throw invalid(`${field}[${index}]`, "a port number")
    }
    return port
  })
}

function parseAppId(value: unknown): DevDeviceConfig["appId"] {
  if (typeof value === "string") {
    const appId = asString(value, "appId")
    return { ios: appId, android: appId }
  }
  const appIds = asObject(value, "appId")
  return {
    ios: asString(appIds.ios, "appId.ios"),
    android: asString(appIds.android, "appId.android"),
  }
}

function parseBuild(value: unknown): DevDeviceBuildConfig {
  const build = asObject(value, "build")
  return {
    workflow: asString(build.workflow, "build.workflow"),
    sourcePaths: asStringList(build.sourcePaths, "build.sourcePaths"),
    defaultBranch: asString(build.defaultBranch ?? "main", "build.defaultBranch"),
    pushCommand: asStringList(build.pushCommand ?? ["git", "push"], "build.pushCommand"),
  }
}

function parseBackend(value: unknown): DevDeviceBackendConfig {
  const backend = asObject(value, "backend")
  return {
    runtimeFile: asString(backend.runtimeFile, "backend.runtimeFile"),
    portPath: asString(backend.portPath, "backend.portPath"),
    originPath:
      backend.originPath === undefined
        ? undefined
        : asString(backend.originPath, "backend.originPath"),
    env: asEnv(backend.env, "backend.env"),
    sharedPorts: asPorts(backend.sharedPorts ?? [], "backend.sharedPorts"),
  }
}

export function validateDevDeviceConfig(raw: unknown): DevDeviceConfig {
  const config = asObject(raw, "root")
  const slug = asString(config.slug, "slug")
  if (!/^[A-Za-z0-9._-]+$/.test(slug)) {
    throw invalid("slug", "the slug of the Expo config")
  }
  return {
    slug,
    appId: parseAppId(config.appId),
    env: asEnv(config.env, "env"),
    artifactsUrl: asString(config.artifactsUrl ?? "dev-clients", "artifactsUrl"),
    build: config.build === undefined ? undefined : parseBuild(config.build),
    backend: config.backend === undefined ? undefined : parseBackend(config.backend),
  }
}

export function loadDevDeviceConfig(cwd: string, configPath?: string): DevDeviceConfig {
  const path = resolve(cwd, configPath ?? DEFAULT_DEV_DEVICE_CONFIG_FILE)
  if (!existsSync(path)) throw new Error(`Dev-device config not found at ${path}`)
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    throw new Error(`Cannot parse ${path}: ${(error as Error).message}`, { cause: error })
  }
  return validateDevDeviceConfig(raw)
}
