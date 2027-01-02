import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { connect, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"

import { planBackend } from "../../../src/cli/dev-device/backend.js"

const config = {
  runtimeFile: "runtime.json",
  portPath: "services.api.port",
  originPath: "services.web.origin",
  env: { EXPO_PUBLIC_API_URL: "http://localhost:{apiPort}", EXPO_PUBLIC_MODE: "local" },
  sharedPorts: [4100],
}

function checkout(runtime?: unknown) {
  const root = mkdtempSync(join(tmpdir(), "dev-backend-"))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  if (runtime) writeFileSync(join(root, "runtime.json"), JSON.stringify(runtime))
  return root
}

async function startBridge() {
  const backend = createServer()
  backend.listen(0, "127.0.0.1")
  await once(backend, "listening")
  onTestFinished(() => void backend.close())
  const { port } = backend.address() as AddressInfo
  const plan = await planBackend(
    config,
    checkout({ services: { api: { port }, web: { origin: "https://app.example.test:8443" } } }),
  )
  if (!plan) throw new Error("expected a backend")
  onTestFinished(plan.close)
  return { backend, plan }
}

describe("planBackend", () => {
  it("is undefined without a configured or running backend", async () => {
    expect(await planBackend(undefined, checkout())).toBeUndefined()
    expect(await planBackend(config, checkout())).toBeUndefined()
    expect(await planBackend(config, checkout({ services: {} }))).toBeUndefined()
  })

  it("uses the port directly without an origin", async () => {
    const plan = await planBackend(config, checkout({ services: { api: { port: 3000 } } }))
    expect(plan).toMatchObject({
      apiPort: 3000,
      env: { EXPO_PUBLIC_API_URL: "http://localhost:3000", EXPO_PUBLIC_MODE: "local" },
      sharedPorts: [4100],
    })
  })

  it("bridges HTTP requests with the public host", async () => {
    const { backend, plan } = await startBridge()
    backend.on("request", (req, res) => {
      res.writeHead(201, { "x-host": req.headers.host ?? "" })
      res.write(`${req.method} ${req.url}\n`)
      req.pipe(res)
    })

    const response = await fetch(`${plan.env.EXPO_PUBLIC_API_URL}/status?a=b%20c`, {
      method: "POST",
      body: "payload",
    })

    expect(response.status).toBe(201)
    expect(response.headers.get("x-host")).toBe("app.example.test:8443")
    expect(await response.text()).toBe("POST /status?a=b%20c\npayload")
  })

  it("bridges WebSocket upgrades until it closes", async () => {
    const { backend, plan } = await startBridge()
    const upgrade = once(backend, "upgrade")
    const client = connect(plan.apiPort, "127.0.0.1").setEncoding("utf8")
    client.write(
      "GET /socket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nfirst",
    )
    const [req, socket, head] = await upgrade
    expect(req.headers.host).toBe("app.example.test:8443")
    socket.write(head)
    let received = ""
    client.on("data", (chunk) => {
      received += chunk
    })
    while (received !== "first") await once(client, "data")

    const closed = once(client, "close")
    plan.close()
    await closed
  })
})
