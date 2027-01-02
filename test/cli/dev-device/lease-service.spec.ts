import { describe, expect, it, vi } from "vitest"

import {
  assertServiceRunning,
  readLeaseServiceStatus,
  resolveLeaseService,
  saturationReason,
  type LeaseServiceStatus,
} from "../../../src/cli/dev-device/lease-service.js"

const idle = { running: 0, reserved: 0, maxRunning: 2, warm: 0 }

function status(
  capacity: Partial<NonNullable<LeaseServiceStatus["capacity"]>> = {},
  queueDepth = 0,
): LeaseServiceStatus {
  return {
    daemon: { health: "running" },
    queueDepth,
    capacity: { ios: idle, android: idle, global: { ...idle, maxRunning: 3 }, ...capacity },
  }
}

describe("saturationReason", () => {
  it("accepts a host with a free device", () => {
    expect(saturationReason(status(), "ios")).toBeUndefined()
  })

  it("counts booting devices and ignores warm ones", () => {
    const booting = { ...idle, running: 1, reserved: 1 }
    expect(saturationReason(status({ ios: booting }), "ios")).toMatch("all 2 ios device(s)")
    expect(saturationReason(status({ ios: booting }), "android")).toBeUndefined()
    expect(saturationReason(status({ ios: { ...idle, running: 2, warm: 1 } }), "ios")).toBe(
      undefined,
    )
  })

  it.each([
    ["the global limit", status({ global: { ...idle, running: 2 } }), "all 2 device(s)"],
    ["a queue", status({}, 1), "1 lease request(s) already wait"],
    ["the RAM budget", status({ ramBudget: { overLimit: true } }), "RAM budget"],
    [
      "memory pressure",
      status({
        memoryPressure: { step: "new-devices-paused", cause: { availablePercent: 12 } },
      }),
      "memory pressure (12% available)",
    ],
  ])("refuses on %s", (_name, value, reason) => {
    expect(saturationReason(value, "ios")).toContain(reason)
  })

  it("accepts a host that only pauses its warm pool", () => {
    expect(
      saturationReason(status({ memoryPressure: { step: "warming-paused" } }), "ios"),
    ).toBeUndefined()
  })
})

describe("lease service access", () => {
  const service = { url: "https://devices.example.com", token: "secret" }

  it("reads its address and token from the environment", () => {
    expect(
      resolveLeaseService({ SIMLOCK_URL: `${service.url}/`, SIMLOCK_TOKEN: "secret" }),
    ).toEqual(service)
    expect(() => resolveLeaseService({})).toThrow("SIMLOCK_URL is not set")
    expect(() => resolveLeaseService({ SIMLOCK_URL: service.url })).toThrow(
      "SIMLOCK_TOKEN is not set",
    )
  })

  it("sends the token", async () => {
    const fetchUrl = vi.fn<typeof fetch>(async () => Response.json(status()))
    await readLeaseServiceStatus(service, fetchUrl)
    expect(fetchUrl).toHaveBeenCalledWith(
      `${service.url}/v1/status`,
      expect.objectContaining({ headers: { authorization: "Bearer secret" } }),
    )
  })

  it("names an unreachable service and a refused token", async () => {
    await expect(
      readLeaseServiceStatus(service, async () => {
        throw new Error("connect ECONNREFUSED")
      }),
    ).rejects.toThrow("does not answer: connect ECONNREFUSED")
    await expect(
      readLeaseServiceStatus(service, async () => new Response("", { status: 401 })),
    ).rejects.toThrow("refused the token (401)")
  })

  it("refuses a service that is still starting", () => {
    expect(() => assertServiceRunning({ daemon: { health: "starting" } })).toThrow(
      "not ready (health: starting)",
    )
  })
})
