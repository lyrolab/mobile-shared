import { once } from "node:events"
import { existsSync, readFileSync } from "node:fs"
import { createServer, request } from "node:http"
import { connect, type AddressInfo, type Socket } from "node:net"
import { resolve } from "node:path"

import type { DevDeviceBackendConfig } from "./config.js"

export interface BackendPlan {
  apiPort: number
  env: Record<string, string>
  sharedPorts: number[]
  close: () => void
}

function readPath(source: unknown, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], source)
}

/** Forwards HTTP and WebSocket traffic to a local port with the public host the backend expects. */
async function startHostBridge(port: number, origin: string) {
  const { host } = new URL(origin)
  const target = { host: "127.0.0.1", port }
  const server = createServer((req, res) => {
    const upstream = request(
      { ...target, method: req.method, path: req.url, headers: { ...req.headers, host } },
      (response) => {
        res.writeHead(response.statusCode ?? 502, response.rawHeaders)
        response.on("error", () => res.destroy())
        response.pipe(res)
      },
    )
    upstream.on("error", () => {
      if (res.headersSent) res.destroy()
      else res.writeHead(502).end()
    })
    res.on("close", () => upstream.destroy())
    req.pipe(upstream)
  })

  const sockets = new Set<Socket>()
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  server.on("upgrade", (req, socket, head) => {
    const upstream = connect(target)
    socket.on("error", () => upstream.destroy())
    socket.on("close", () => upstream.destroy())
    upstream.on("error", () => socket.destroy())
    upstream.on("close", () => socket.destroy())
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`, `Host: ${host}`]
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      const name = req.rawHeaders[index] ?? ""
      if (name.toLowerCase() !== "host") lines.push(`${name}: ${req.rawHeaders[index + 1]}`)
    }
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`, "latin1")
    upstream.write(head)
    socket.pipe(upstream).pipe(socket)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  return {
    port: (server.address() as AddressInfo).port,
    close() {
      server.close()
      for (const socket of sockets) socket.destroy()
    },
  }
}

/** How the device reaches the local backend, or undefined when none runs. */
export async function planBackend(
  config: DevDeviceBackendConfig | undefined,
  repositoryRoot: string,
): Promise<BackendPlan | undefined> {
  if (!config) return undefined
  const runtimePath = resolve(repositoryRoot, config.runtimeFile)
  if (!existsSync(runtimePath)) return undefined
  const runtime: unknown = JSON.parse(readFileSync(runtimePath, "utf8"))
  const backendPort = readPath(runtime, config.portPath)
  if (typeof backendPort !== "number" || !Number.isInteger(backendPort)) return undefined
  const origin = config.originPath ? readPath(runtime, config.originPath) : undefined
  const bridge = typeof origin === "string" ? await startHostBridge(backendPort, origin) : undefined
  const apiPort = bridge?.port ?? backendPort
  return {
    apiPort,
    env: Object.fromEntries(
      Object.entries(config.env).map(([name, value]) => [
        name,
        value.replaceAll("{apiPort}", String(apiPort)),
      ]),
    ),
    sharedPorts: config.sharedPorts,
    close: () => bridge?.close(),
  }
}
