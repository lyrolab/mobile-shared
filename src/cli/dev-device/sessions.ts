import { createHash } from "node:crypto"

import type { ConcretePlatform } from "../args.js"
import type { CommandRunner, RunCommandOptions } from "../runner.js"

/** One session per checkout and platform, so a later `--release` finds it without any state. */
export function sessionName(slug: string, checkout: string, platform: ConcretePlatform): string {
  const digest = createHash("sha256").update(checkout).digest("hex").slice(0, 8)
  return `${slug}-${digest}-${platform}`
}

/** The proxy names a leased session `<client>.<lease id>:<session>`. */
export function parseLeaseId(sessionListJson: string, session: string): string | undefined {
  const parsed = JSON.parse(sessionListJson) as {
    data?: { sessions?: { name?: string }[] }
  }
  const entry = parsed.data?.sessions?.find((item) => item.name?.endsWith(`:${session}`))
  return /\.([0-9a-f]{32}):/.exec(entry?.name ?? "")?.[1]
}

export async function findHeldLease(
  runner: CommandRunner,
  session: string,
  options: RunCommandOptions,
): Promise<string | undefined> {
  const result = await runner.run(
    "agent-device",
    ["session", "list", "--json", "--session", session],
    { ...options, streamOutput: false },
  )
  if (result.exitCode !== 0) return undefined
  try {
    return parseLeaseId(result.stdout, session)
  } catch {
    return undefined
  }
}

/** Ends the session and its lease. Returns what went wrong, empty when nothing did. */
export async function releaseSession(
  runner: CommandRunner,
  session: string,
  options: RunCommandOptions,
): Promise<string[]> {
  const failures: string[] = []
  for (const step of ["close", "disconnect"]) {
    try {
      const result = await runner.run("agent-device", [step, "--session", session], {
        ...options,
        streamOutput: false,
      })
      const output = `${result.stdout}\n${result.stderr}`.trim()
      const nothingOpen = step === "close" && output.includes("SESSION_NOT_FOUND")
      if (result.exitCode !== 0 && !nothingOpen) {
        failures.push(`${step}: ${output || `exit ${result.exitCode}`}`)
      }
    } catch (error) {
      failures.push(`${step}: ${(error as Error).message}`)
    }
  }
  return failures
}
