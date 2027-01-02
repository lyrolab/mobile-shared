import type { ChildProcess, SpawnOptions } from "node:child_process"
import { createServer, type AddressInfo } from "node:net"

import { isTunnelReady, tunnelArguments, TunnelError, type Tunnel } from "./tunnels.js"

const METRO_START_ATTEMPTS = 120
const METRO_POLL_INTERVAL_MS = 1000

export type SpawnProcess = (command: string, args: string[], options: SpawnOptions) => ChildProcess

export function findFreePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer()
    server.once("error", fail)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      server.close(() => done(port))
    })
  })
}

export interface MetroInput {
  port: number
  cwd: string
  env: NodeJS.ProcessEnv
  spawnProcess: SpawnProcess
  /** Receives what went wrong, or nothing after a clean exit. */
  onExit: (problem?: string) => void
}

export function spawnMetro({ port, cwd, env, spawnProcess, onExit }: MetroInput): ChildProcess {
  const metro = spawnProcess("expo", ["start", "--dev-client", "--port", String(port)], {
    cwd,
    env,
    stdio: ["ignore", "inherit", "inherit"],
  })
  metro.once("error", (error) => onExit(error.message))
  metro.once("exit", (code, signal) => {
    onExit(code === 0 ? undefined : `${signal ?? `code ${code}`}`)
  })
  return metro
}

export async function waitForMetro(
  port: number,
  fetchUrl: typeof fetch,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 0; attempt < METRO_START_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchUrl(`http://localhost:${port}/status`)
      if ((await response.text()).includes("running")) return
    } catch {
      // Metro is not listening yet.
    }
    await sleep(METRO_POLL_INTERVAL_MS)
  }
  throw new Error("Metro did not start within 2 minutes")
}

export interface OpenTunnelInput {
  ports: number[]
  leaseId: string
  serviceUrl: string
  env: NodeJS.ProcessEnv
  spawnProcess: SpawnProcess
  onSpawn: (tunnel: Tunnel) => void
  onLost: (error: Error) => void
}

export function openTunnel(input: OpenTunnelInput): Promise<Tunnel> {
  const { ports, leaseId, serviceUrl, env, spawnProcess, onSpawn, onLost } = input
  return new Promise((done, fail) => {
    const child = spawnProcess("simlock", tunnelArguments(ports, leaseId, serviceUrl), {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const tunnel = { kill: () => void child.kill() }
    onSpawn(tunnel)
    let output = ""
    let ready = false
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8")
      if (!ready && isTunnelReady(output, ports)) {
        ready = true
        done(tunnel)
      }
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8")
    })
    child.once("error", fail)
    child.once("close", () => {
      const error = new TunnelError(ports, output)
      if (ready) onLost(error)
      else fail(error)
    })
  })
}
