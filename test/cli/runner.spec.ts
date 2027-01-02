import { expect, it } from "vitest"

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
