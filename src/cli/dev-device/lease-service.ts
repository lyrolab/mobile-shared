import type { ConcretePlatform } from "../args.js"

const STATUS_TIMEOUT_MS = 15_000

interface RunningCapacity {
  running: number
  reserved: number
  maxRunning: number
  warm: number
}

/** The fields of Simlock's `GET /v1/status` that decide whether a lease request can be served. */
export interface LeaseServiceStatus {
  daemon?: { health?: string }
  queueDepth?: number
  capacity?: Record<ConcretePlatform | "global", RunningCapacity> & {
    ramBudget?: { overLimit: boolean }
    memoryPressure?: { step: string; cause?: { availablePercent?: number } }
  }
}

export interface LeaseService {
  url: string
  token: string
}

export function resolveLeaseService(env: NodeJS.ProcessEnv): LeaseService {
  const url = env.SIMLOCK_URL
  if (!url) throw new Error("SIMLOCK_URL is not set")
  const token = env.SIMLOCK_TOKEN || env.AGENT_DEVICE_DAEMON_AUTH_TOKEN
  if (!token) throw new Error("SIMLOCK_TOKEN is not set")
  return { url: url.replace(/\/+$/, ""), token }
}

export async function readLeaseServiceStatus(
  service: LeaseService,
  fetchUrl: typeof fetch,
): Promise<LeaseServiceStatus> {
  let response: Response
  try {
    response = await fetchUrl(`${service.url}/v1/status`, {
      headers: { authorization: `Bearer ${service.token}` },
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(
      `The lease service at ${service.url} does not answer: ${(error as Error).message}`,
      { cause: error },
    )
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(`The lease service at ${service.url} refused the token (${response.status})`)
  }
  if (!response.ok) {
    throw new Error(`The lease service at ${service.url} answered ${response.status}`)
  }
  return (await response.json()) as LeaseServiceStatus
}

export function assertServiceRunning(status: LeaseServiceStatus): void {
  const health = status.daemon?.health
  if (health !== "running" || !status.capacity) {
    throw new Error(`The lease service is not ready (health: ${health ?? "unknown"})`)
  }
}

/** Warm devices are idle: the service hands them out or replaces them. */
function isFull({ running, reserved, warm, maxRunning }: RunningCapacity): boolean {
  return running + reserved - warm >= maxRunning
}

/** Why a lease request would wait or fail on this host, or undefined when it can be served. */
export function saturationReason(
  status: LeaseServiceStatus,
  platform: ConcretePlatform,
): string | undefined {
  const { capacity, queueDepth = 0 } = status
  if (!capacity) return "it reports no capacity"
  if (capacity.memoryPressure?.step === "new-devices-paused") {
    const available = capacity.memoryPressure.cause?.availablePercent
    return `it pauses new devices under memory pressure${
      available === undefined ? "" : ` (${available}% available)`
    }`
  }
  if (capacity.ramBudget?.overLimit) return "its RAM budget is exceeded"
  if (queueDepth > 0) return `${queueDepth} lease request(s) already wait`
  if (isFull(capacity[platform])) {
    return `all ${capacity[platform].maxRunning} ${platform} device(s) are in use`
  }
  if (isFull(capacity.global)) return `all ${capacity.global.maxRunning} device(s) are in use`
  return undefined
}
