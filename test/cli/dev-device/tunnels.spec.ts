import { describe, expect, it, vi } from "vitest"

import {
  isTunnelReady,
  planTunnels,
  superviseSharedTunnel,
  TunnelError,
  tunnelArguments,
} from "../../../src/cli/dev-device/tunnels.js"

const backend = { apiPort: 3000, env: {}, sharedPorts: [4100, 4200], close: () => {} }

describe("planTunnels", () => {
  it("separates the shared ports on iOS only", () => {
    expect(planTunnels("ios", 9000, backend)).toEqual({
      session: [9000, 3000],
      shared: [4100, 4200],
    })
    expect(planTunnels("android", 9000, backend)).toEqual({
      session: [9000, 3000, 4100, 4200],
      shared: [],
    })
    expect(planTunnels("ios", 9000, undefined)).toEqual({ session: [9000], shared: [] })
  })
})

it("names the ports, lease and service, and waits for every port", () => {
  expect(tunnelArguments([1, 2], "lease", "https://devices.example.com").join(" ")).toBe(
    "tunnel reverse 1 reverse 2 --lease lease --url https://devices.example.com",
  )
  expect(isTunnelReady("reverse device:1 -> x", [1, 2])).toBe(false)
  expect(isTunnelReady("reverse device:1 -> x\nreverse device:2 -> x", [1, 2])).toBe(true)
})

describe("superviseSharedTunnel", () => {
  const inUse = () => new TunnelError([4100], "TUNNEL_PORT_IN_USE")

  function setup(open: Parameters<typeof superviseSharedTunnel>[0]["open"]) {
    const timers: (() => void)[] = []
    const cancel = vi.fn()
    const supervisor = superviseSharedTunnel({
      port: 4100,
      open,
      schedule: (callback) => timers.push(callback),
      cancel,
      log: () => {},
    })
    return { supervisor, timers, cancel }
  }

  it("shares a port in use, then takes it over", async () => {
    const kill = vi.fn()
    const open = vi.fn().mockRejectedValueOnce(inUse()).mockResolvedValueOnce({ kill })
    const { supervisor, timers } = setup(open)
    await supervisor.start()
    timers[0]?.()
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2))
    await Promise.resolve()
    supervisor.stop()
    expect(kill).toHaveBeenCalledOnce()
  })

  it("fails on any other first error", async () => {
    const { supervisor, timers } = setup(async () => {
      throw new TunnelError([4100], "unauthorized")
    })
    await expect(supervisor.start()).rejects.toThrow("unauthorized")
    expect(timers).toHaveLength(0)
  })

  it("retries a lost tunnel, and stops for good", async () => {
    let lose = () => {}
    const { supervisor, timers, cancel } = setup(async (_port, onLost) => {
      lose = onLost
      return { kill: () => {} }
    })
    await supervisor.start()
    lose()
    expect(timers).toHaveLength(1)
    supervisor.stop()
    expect(cancel).toHaveBeenCalledOnce()
    lose()
    expect(timers).toHaveLength(1)
  })
})
