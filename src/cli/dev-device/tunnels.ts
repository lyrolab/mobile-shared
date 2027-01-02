import type { ConcretePlatform } from "../args.js"
import type { BackendPlan } from "./backend.js"

export const SHARED_TUNNEL_RETRY_MS = 5000

export class TunnelError extends Error {
  readonly portInUse: boolean

  constructor(ports: number[], output: string) {
    const portInUse = output.includes("TUNNEL_PORT_IN_USE")
    super(
      portInUse
        ? `Another lease already tunnels one of the ports ${ports.join(", ")}:\n${output.trim()}`
        : `simlock tunnel stopped:\n${output.trim()}`,
    )
    this.name = "TunnelError"
    this.portInUse = portInUse
  }
}

export interface TunnelPlan {
  /** Ports of this session: losing one ends it. */
  session: number[]
  /** Ports another lease may already tunnel to the same service. */
  shared: number[]
}

export function planTunnels(
  platform: ConcretePlatform,
  metroPort: number,
  backend: BackendPlan | undefined,
): TunnelPlan {
  if (!backend) return { session: [metroPort], shared: [] }
  const session = [metroPort, backend.apiPort]
  // iOS simulators share the network of their host; each Android emulator has its own.
  if (platform === "ios") return { session, shared: backend.sharedPorts }
  return { session: [...session, ...backend.sharedPorts], shared: [] }
}

export function tunnelArguments(ports: number[], leaseId: string, serviceUrl: string): string[] {
  return [
    "tunnel",
    ...ports.flatMap((port) => ["reverse", String(port)]),
    "--lease",
    leaseId,
    "--url",
    serviceUrl,
  ]
}

export function isTunnelReady(output: string, ports: number[]): boolean {
  return ports.every((port) => output.includes(`reverse device:${port} `))
}

export interface Tunnel {
  kill: () => void
}

export interface SharedTunnelInput {
  port: number
  open: (port: number, onLost: () => void) => Promise<Tunnel>
  schedule: (callback: () => void, ms: number) => unknown
  cancel: (handle: unknown) => void
  log: (message: string) => void
}

/** Keeps a shared port tunnelled: takes it over when the lease that owns it goes away. */
export function superviseSharedTunnel({ port, open, schedule, cancel, log }: SharedTunnelInput) {
  let stopped = false
  let tunnel: Tunnel | undefined
  let pending: unknown

  function retry() {
    pending = schedule(() => {
      pending = undefined
      void attempt(false)
    }, SHARED_TUNNEL_RETRY_MS)
  }

  function onLost() {
    if (stopped) return
    tunnel = undefined
    log(`Lost the tunnel on port ${port}; retrying in the background`)
    retry()
  }

  async function attempt(first: boolean) {
    if (stopped) return
    let opened: Tunnel
    try {
      opened = await open(port, onLost)
    } catch (error) {
      if (stopped) return
      const portInUse = error instanceof TunnelError && error.portInUse
      if (first && !portInUse) throw error
      if (first) log(`Port ${port} is tunnelled by another lease; sharing it`)
      retry()
      return
    }
    if (stopped) {
      opened.kill()
      return
    }
    tunnel = opened
    if (!first) log(`Port ${port} is tunnelled by this session`)
  }

  return {
    start: () => attempt(true),
    stop() {
      stopped = true
      if (pending !== undefined) cancel(pending)
      tunnel?.kill()
    },
  }
}
