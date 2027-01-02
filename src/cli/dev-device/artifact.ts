import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { ReadableStream } from "node:stream/web"

import type { ConcretePlatform } from "../args.js"
import type { CommandRunner, RunCommandOptions } from "../runner.js"
import { runForOutput } from "./commands.js"

export interface ArtifactInput {
  platform: ConcretePlatform
  /** `--artifact`: a path or URL of a client built elsewhere. */
  given?: string
  cwd: string
  cacheDir: string
  artifactsUrl: string
  runner: CommandRunner
  commandOptions: RunCommandOptions
  fetchUrl: typeof fetch
  readFingerprint: () => Promise<string>
  build: (fingerprint: string, url: string) => Promise<void>
  log: (message: string) => void
}

export function parseFingerprint(output: string): string {
  const { hash } = JSON.parse(output) as { hash?: unknown }
  if (typeof hash !== "string" || !/^[a-f0-9]{8,64}$/.test(hash)) {
    throw new Error("The fingerprint command printed no hash")
  }
  return hash
}

export function artifactFileName(platform: ConcretePlatform, name: string): string {
  return `${platform}-${name}.${platform === "ios" ? "tar.gz" : "apk"}`
}

export function resolveCacheDir(env: NodeJS.ProcessEnv, slug: string): string {
  const base = env.XDG_CACHE_HOME || join(env.HOME ?? "", ".cache")
  return join(base, "mobile-shared", slug, "dev-client")
}

export function resolveArtifactsUrl(artifactsUrl: string, serviceUrl: string): string {
  return new URL(artifactsUrl, `${serviceUrl}/`).href.replace(/\/+$/, "")
}

async function isServed(url: string, fetchUrl: typeof fetch, signal?: AbortSignal) {
  const response = await fetchUrl(url, { method: "HEAD", signal })
  if (response.ok) return true
  if (response.status === 404) return false
  throw new Error(`${url} answered ${response.status}`)
}

async function download(
  url: string,
  destination: string,
  fetchUrl: typeof fetch,
  signal?: AbortSignal,
) {
  const response = await fetchUrl(url, { signal })
  if (!response.ok || !response.body) {
    throw new Error(`Cannot download ${url} (${response.status})`)
  }
  mkdirSync(dirname(destination), { recursive: true })
  const partial = `${destination}.partial`
  await pipeline(Readable.fromWeb(response.body as ReadableStream), createWriteStream(partial), {
    signal,
  })
  renameSync(partial, destination)
}

function findApp(directory: string, archive: string): string {
  // macOS archives carry `._` metadata files next to the real entries.
  const app = readdirSync(directory)
    .filter((name) => name.endsWith(".app") && !name.startsWith("._"))
    .toSorted()[0]
  if (!app) throw new Error(`${archive} holds no .app`)
  return join(directory, app)
}

async function extractApp(
  archive: string,
  destination: string,
  { runner, commandOptions }: ArtifactInput,
): Promise<string> {
  const partial = `${destination}.partial`
  rmSync(partial, { recursive: true, force: true })
  mkdirSync(partial, { recursive: true })
  await runForOutput(runner, "tar", ["-xzf", archive, "-C", partial], commandOptions)
  findApp(partial, archive)
  rmSync(destination, { recursive: true, force: true })
  renameSync(partial, destination)
  return findApp(destination, archive)
}

async function obtainGiven(given: string, input: ArtifactInput): Promise<string> {
  const { platform, cwd, cacheDir, fetchUrl, commandOptions } = input
  const cached = join(cacheDir, artifactFileName(platform, "given"))
  let location = resolve(cwd, given)
  if (/^https?:/.test(given)) {
    await download(given, cached, fetchUrl, commandOptions.signal)
    location = cached
  } else if (!existsSync(location)) {
    throw new Error(`No artifact at ${location}`)
  }
  if (platform === "android" || location.endsWith(".app")) return location
  return extractApp(location, `${cached}.app-dir`, input)
}

/** Path of an installable client: given, cached, served, or built then served. */
export async function obtainArtifact(input: ArtifactInput): Promise<string> {
  const { platform, given, cacheDir, artifactsUrl, fetchUrl, commandOptions, log } = input
  if (given) return obtainGiven(given, input)

  const fingerprint = await input.readFingerprint()
  const fileName = artifactFileName(platform, fingerprint)
  const cached = join(cacheDir, fileName)
  if (existsSync(cached)) {
    log(`Cached client ${fileName}`)
  } else {
    const url = `${artifactsUrl}/${fileName}`
    if (!(await isServed(url, fetchUrl, commandOptions.signal))) {
      await input.build(fingerprint, url)
      if (!(await isServed(url, fetchUrl, commandOptions.signal))) {
        throw new Error(`The build finished but ${url} is not served`)
      }
    }
    log(`Downloading ${url}`)
    await download(url, cached, fetchUrl, commandOptions.signal)
  }
  if (platform === "android") return cached
  const extracted = `${cached}.app-dir`
  return existsSync(extracted) ? findApp(extracted, cached) : extractApp(cached, extracted, input)
}
