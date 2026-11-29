import { createHash } from "node:crypto"
import { createReadStream, existsSync } from "node:fs"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"

import type { IosUploader } from "./config.js"

export const RELEASE_MANIFEST_SCHEMA_VERSION = 1
export const DEFAULT_RELEASE_MANIFEST_FILE = "release-manifest.json"

export interface IosArtifactRecord {
  path: string
  sha256: string
  sizeBytes: number
  bundleIdentifier: string
  buildNumber: number
  exportMethod: string
  uploader: IosUploader
}

export interface AndroidArtifactRecord {
  path: string
  sha256: string
  sizeBytes: number
  applicationId: string
  versionCode: number
  track: string
}

export interface ReleaseManifest {
  schemaVersion: 1
  appName: string
  channel: string
  gitCommitSha: string
  gitBranch: string
  createdAt: string
  artifacts: {
    ios?: IosArtifactRecord
    android?: AndroidArtifactRecord
  }
}

export function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256")
    const stream = createReadStream(filePath)
    stream.on("data", (chunk) => hash.update(chunk))
    stream.on("error", rejectPromise)
    stream.on("end", () => resolvePromise(hash.digest("hex")))
  })
}

export function resolveArtifactPath(manifestPath: string, artifactPath: string): string {
  if (isAbsolute(artifactPath)) {
    return artifactPath
  }
  return resolve(dirname(resolve(manifestPath)), artifactPath)
}

export function toManifestArtifactPath(manifestPath: string, artifactAbsolutePath: string): string {
  const manifestDir = dirname(resolve(manifestPath))
  const resolvedArtifact = resolve(artifactAbsolutePath)
  const rel = relative(manifestDir, resolvedArtifact)
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return resolvedArtifact
  }
  return rel.split(sep).join("/")
}

export async function inspectArtifactFile(
  filePath: string,
): Promise<{ path: string; sha256: string; sizeBytes: number }> {
  const resolvedPath = resolve(filePath)
  if (!existsSync(resolvedPath)) {
    throw new Error(`Release artifact not found at "${resolvedPath}".`)
  }
  const info = await stat(resolvedPath)
  if (!info.isFile() || info.size === 0) {
    throw new Error(`Release artifact at "${resolvedPath}" must be a non-empty file.`)
  }
  const sha256 = await computeFileSha256(resolvedPath)
  return {
    path: resolvedPath,
    sha256,
    sizeBytes: info.size,
  }
}

export async function writeReleaseManifest(
  manifestPath: string,
  manifest: ReleaseManifest,
): Promise<string> {
  const resolvedPath = resolve(manifestPath)
  await mkdir(dirname(resolvedPath), { recursive: true })
  await writeFile(resolvedPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  return resolvedPath
}

export async function readReleaseManifest(manifestPath: string): Promise<ReleaseManifest> {
  const resolvedPath = resolve(manifestPath)
  if (!existsSync(resolvedPath)) {
    throw new Error(
      `Release manifest not found at "${resolvedPath}". Run "mobile-shared release build" first or pass --manifest <path>.`,
    )
  }

  const raw = await readFile(resolvedPath, "utf8")
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(
      `Failed to parse release manifest "${resolvedPath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid release manifest at "${resolvedPath}": expected a JSON object.`)
  }

  const record = parsed as Record<string, unknown>
  if (record.schemaVersion !== RELEASE_MANIFEST_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported release manifest schemaVersion "${String(record.schemaVersion)}". Expected ${RELEASE_MANIFEST_SCHEMA_VERSION}.`,
    )
  }

  if (
    typeof record.channel !== "string" ||
    !record.channel.trim() ||
    typeof record.appName !== "string" ||
    !record.appName.trim() ||
    typeof record.gitCommitSha !== "string" ||
    typeof record.artifacts !== "object" ||
    record.artifacts === null
  ) {
    throw new Error(`Invalid release manifest at "${resolvedPath}": missing required fields.`)
  }

  return record as unknown as ReleaseManifest
}
