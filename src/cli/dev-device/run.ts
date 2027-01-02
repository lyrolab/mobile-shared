import { spawn } from "node:child_process"
import type { EventEmitter } from "node:events"
import { delimiter, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

import type { ConcretePlatform } from "../args.js"
import { createSpawnCommandRunner, type CommandRunner, type RunCommandOptions } from "../runner.js"
import {
  obtainArtifact,
  parseFingerprint,
  resolveArtifactsUrl,
  resolveCacheDir,
} from "./artifact.js"
import { planBackend } from "./backend.js"
import { runRemoteBuild } from "./build.js"
import { runForOutput } from "./commands.js"
import { loadDevDeviceConfig, type DevDeviceConfig } from "./config.js"
import {
  assertServiceRunning,
  readLeaseServiceStatus,
  resolveLeaseService,
  saturationReason,
  type LeaseService,
} from "./lease-service.js"
import {
  findFreePort,
  openTunnel,
  spawnMetro,
  waitForMetro,
  type SpawnProcess,
} from "./processes.js"
import { findHeldLease, releaseSession, sessionName } from "./sessions.js"
import { planTunnels, superviseSharedTunnel, type Tunnel } from "./tunnels.js"

export interface DevDeviceOptions {
  /** Default: "ios". With `release`, no platform means every session of the checkout. */
  platform?: ConcretePlatform
  device?: string
  os?: string
  artifact?: string
  release?: boolean
  configPath?: string
  cwd?: string
}

export interface DevDeviceDeps {
  runner?: CommandRunner
  processEnv?: NodeJS.ProcessEnv
  log?: (message: string) => void
  spawnProcess?: SpawnProcess
  fetchUrl?: typeof fetch
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Emits the signals that end a run. Default: `process`. */
  signals?: EventEmitter
}

interface Context {
  cwd: string
  repositoryRoot: string
  config: DevDeviceConfig
  service: LeaseService
  env: NodeJS.ProcessEnv
  runner: CommandRunner
  log: (message: string) => void
  spawnProcess: SpawnProcess
  fetchUrl: typeof fetch
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** Longer than the 90 s `agent-device` gives its own requests. */
const RELEASE_STEP_TIMEOUT_MS = 100_000

const END_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"]

/** The session ended because someone stopped it, not because something failed. */
class SessionStopped extends Error {}

function launchUrl(slug: string, metroPort: number): string {
  const metro = encodeURIComponent(`http://localhost:${metroPort}`)
  return `exp+${slug}://expo-development-client/?url=${metro}`
}

async function createContext(options: DevDeviceOptions, deps: DevDeviceDeps): Promise<Context> {
  const cwd = resolve(options.cwd ?? process.cwd())
  const processEnv = deps.processEnv ?? process.env
  const runner = deps.runner ?? createSpawnCommandRunner()
  const service = resolveLeaseService(processEnv)
  const repositoryRoot = (
    await runForOutput(runner, "git", ["rev-parse", "--show-toplevel"], { cwd, env: processEnv })
  ).trim()
  return {
    cwd,
    repositoryRoot,
    config: loadDevDeviceConfig(cwd, options.configPath),
    service,
    env: {
      ...processEnv,
      SIMLOCK_TOKEN: service.token,
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: service.token,
      PATH: [
        join(cwd, "node_modules/.bin"),
        join(repositoryRoot, "node_modules/.bin"),
        processEnv.PATH ?? "",
      ].join(delimiter),
    },
    runner,
    log: deps.log ?? ((message) => console.log(message)),
    spawnProcess: deps.spawnProcess ?? spawn,
    fetchUrl: deps.fetchUrl ?? fetch,
    sleep:
      deps.sleep ??
      (async (ms, signal) => {
        await delay(ms, undefined, { signal })
      }),
  }
}

async function releaseCheckout(context: Context, platform?: ConcretePlatform): Promise<void> {
  const { config, repositoryRoot, runner, env, cwd, log } = context
  const failures: string[] = []
  for (const target of platform ? [platform] : (["ios", "android"] as const)) {
    const session = sessionName(config.slug, repositoryRoot, target)
    const problems = await releaseSession(runner, session, { cwd, env })
    if (problems.length === 0) log(`Released session ${session}`)
    else failures.push(`${session}: ${problems.join("; ")}`)
  }
  if (failures.length > 0) throw new Error(`Could not release:\n${failures.join("\n")}`)
}

async function assertDeviceAvailable(
  context: Context,
  platform: ConcretePlatform,
  session: string,
  commandOptions: RunCommandOptions,
): Promise<void> {
  const status = await readLeaseServiceStatus(context.service, context.fetchUrl)
  assertServiceRunning(status)
  const reason = saturationReason(status, platform)
  // A session that holds its device needs no new lease.
  if (!reason || (await findHeldLease(context.runner, session, commandOptions))) return
  throw new Error(
    `The lease service is saturated: ${reason}. Nothing was requested; run again later.`,
  )
}

/** Installs the development client on one leased device, serves it with Metro and opens it. */
export async function runDevDevice(
  options: DevDeviceOptions,
  deps: DevDeviceDeps = {},
): Promise<void> {
  const context = await createContext(options, deps)
  if (options.release) return releaseCheckout(context, options.platform)

  const { cwd, repositoryRoot, config, service, env, runner, log, spawnProcess, fetchUrl } = context
  const platform = options.platform ?? "ios"
  const session = sessionName(config.slug, repositoryRoot, platform)
  const appId = config.appId[platform]
  const stop = new AbortController()
  const { signal } = stop
  const commandOptions = { cwd, env, signal }
  const expoEnv = { ...env, ...config.env }
  const sleep = (ms: number) => context.sleep(ms, signal)
  const cleanups: (() => void)[] = []
  let leaseRequested = false
  let ready = false

  const interrupt = () => stop.abort(new SessionStopped("Interrupted"))
  const signals = deps.signals ?? process
  for (const name of END_SIGNALS) signals.on(name, interrupt)
  const stopped = new Promise<never>((_done, fail) => {
    signal.addEventListener("abort", () => fail(signal.reason as Error), { once: true })
  })
  stopped.catch(() => {})

  const agentDevice = (...args: string[]) =>
    runForOutput(runner, "agent-device", [...args, "--session", session], commandOptions)

  async function start() {
    await assertDeviceAvailable(context, platform, session, commandOptions)

    const artifactsUrl = resolveArtifactsUrl(config.artifactsUrl, service.url)
    const artifact = await obtainArtifact({
      platform,
      given: options.artifact,
      cwd,
      cacheDir: resolveCacheDir(env, config.slug),
      artifactsUrl,
      runner,
      commandOptions,
      fetchUrl,
      log,
      readFingerprint: async () =>
        parseFingerprint(
          await runForOutput(
            runner,
            "expo-updates",
            ["fingerprint:generate", "--platform", platform],
            { ...commandOptions, env: expoEnv },
          ),
        ),
      build: async (fingerprint, url) => {
        if (!config.build) {
          throw new Error(
            `${url} is not served and the config has no "build". Pass --artifact <path|url>.`,
          )
        }
        await runRemoteBuild({
          platform,
          fingerprint,
          build: config.build,
          runner,
          commandOptions: { ...commandOptions, cwd: repositoryRoot },
          sleep,
          log,
        })
      },
    })

    const backend = await planBackend(config.backend, repositoryRoot)
    if (backend) cleanups.push(backend.close)
    signal.throwIfAborted()
    const metroPort = await findFreePort()
    signal.throwIfAborted()
    const metro = spawnMetro({
      port: metroPort,
      cwd,
      env: { ...expoEnv, ...backend?.env },
      spawnProcess,
      onExit: (problem) => {
        if (!ready) stop.abort(new Error(`Metro exited while starting (${problem ?? "code 0"})`))
        else if (problem) stop.abort(new Error(`Metro stopped (${problem})`))
        else stop.abort(new SessionStopped("Metro exited"))
      },
    })
    cleanups.push(() => void metro.kill())
    await waitForMetro(metroPort, fetchUrl, sleep)

    // A build can take long enough for the host to fill up.
    await assertDeviceAvailable(context, platform, session, commandOptions)
    signal.throwIfAborted()
    leaseRequested = true
    await agentDevice("connect", "proxy", "--daemon-base-url", `${service.url}/v1/agent-device`)
    log(`Requesting one ${platform} device and waiting for it`)
    // `install` makes the single lease request and waits for its answer, so it gets no timeout here.
    await agentDevice(
      "install",
      appId,
      artifact,
      "--platform",
      platform,
      ...(options.device ? ["--device", options.device] : []),
      ...(options.os ? ["--os", options.os] : []),
    )
    // `install` binds the session to its device: `open` refuses a second `--device`.
    await agentDevice("open", appId, "--platform", platform)
    const leaseId = await findHeldLease(runner, session, commandOptions)
    if (!leaseId) throw new Error(`No lease found for session ${session}`)

    const tunnel = (ports: number[], onLost: (error: Error) => void): Promise<Tunnel> =>
      openTunnel({
        ports,
        leaseId,
        serviceUrl: service.url,
        env,
        spawnProcess,
        onSpawn: ({ kill }) => cleanups.push(kill),
        onLost,
      })
    const plan = planTunnels(platform, metroPort, backend)
    await tunnel(plan.session, (error) => stop.abort(error))
    for (const port of plan.shared) {
      signal.throwIfAborted()
      const supervisor = superviseSharedTunnel({
        port,
        open: (sharedPort, onLost) => tunnel([sharedPort], onLost),
        schedule: setTimeout,
        cancel: (handle) => clearTimeout(handle as NodeJS.Timeout),
        log,
      })
      // Before the kills of its tunnels, so that they do not count as lost.
      cleanups.unshift(supervisor.stop)
      await supervisor.start()
    }
    await agentDevice(
      "open",
      appId,
      "--platform",
      platform,
      "--launch-url",
      launchUrl(config.slug, metroPort),
    )
    ready = true
    log(
      [
        `Metro: http://localhost:${metroPort}`,
        `Backend: ${backend ? `http://localhost:${backend.apiPort}` : "default of the app"}`,
        `Session: ${session} (lease ${leaseId})`,
        "Stop with Ctrl-C: the device is released",
      ].join("\n"),
    )
  }

  const starting = start()
  try {
    await Promise.race([starting, stopped])
    await stopped
  } catch (error) {
    const stoppedByUser = error instanceof SessionStopped
    stop.abort(error)
    for (const cleanup of cleanups) cleanup()
    // The release must come after the lease request is gone, and `starting` can still add cleanups.
    await starting.catch(() => {})
    for (const cleanup of cleanups) cleanup()
    const problems = leaseRequested
      ? await releaseSession(runner, session, {
          cwd,
          env,
          isolatedTimeoutMs: RELEASE_STEP_TIMEOUT_MS,
        })
      : []
    if (problems.length > 0) {
      const config = options.configPath ? ` --config ${options.configPath}` : ""
      const message = [
        `Could not release session ${session}: ${problems.join("; ")}`,
        `Its device may still be leased. Release it with: mobile-shared dev-device --release --platform ${platform}${config}`,
      ].join("\n")
      if (stoppedByUser) throw new Error(message, { cause: error })
      log(message)
    } else if (leaseRequested) {
      log(`Released session ${session}`)
    }
    if (!stoppedByUser) throw error
  } finally {
    // Last, so that a second signal cannot end the process before the release.
    for (const name of END_SIGNALS) signals.off(name, interrupt)
  }
}
