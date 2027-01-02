import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, onTestFinished, vi } from "vitest"

import { createSpawnCommandRunner } from "../../src/cli/index.js"

it("rejects once an aborted command is gone", async () => {
  const stop = new AbortController()
  const running = createSpawnCommandRunner().run(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { signal: stop.signal },
  )
  stop.abort()
  await expect(running).rejects.toThrow("aborted")
})

it("runs an isolated command in its own process group", async () => {
  const script = "echo $$; ps -o pgid= -p $$"
  const run = async (isolatedTimeoutMs?: number) => {
    const { stdout } = await createSpawnCommandRunner().run("sh", ["-c", script], {
      streamOutput: false,
      isolatedTimeoutMs,
    })
    return stdout.trim().split(/\s+/)
  }
  const [pid, group] = await run(10_000)
  expect(group).toBe(pid)
  const [sharedPid, sharedGroup] = await run()
  expect(sharedGroup).not.toBe(sharedPid)
})

it("kills the whole group of an isolated command at its time limit", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const pidFile = join(directory, "pid")
  const script = `trap "" TERM INT; sleep 30 & echo $! > "${pidFile}"; wait`
  await expect(
    createSpawnCommandRunner().run("sh", ["-c", script], { isolatedTimeoutMs: 500 }),
  ).rejects.toThrow("no answer after 0.5 s")
  const descendant = Number(readFileSync(pidFile, "utf8"))
  await vi.waitFor(() => expect(() => process.kill(descendant, 0)).toThrow("ESRCH"))
})
