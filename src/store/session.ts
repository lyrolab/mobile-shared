import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { CommandRunner, RunCommandResult } from "../cli/runner.js"
import { CommandExecutionError } from "../cli/runner.js"

const COMMAND_TIMEOUT_MS = 120_000
const CLEANUP_TIMEOUT_MS = 60_000

export interface CommandOptions {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

export interface CommandSession {
  /** Runs a command to its end, within a time limit; rejects once the capture is cancelled. */
  run(command: string, args: string[], options?: CommandOptions): Promise<RunCommandResult>
  /** The same, for what must not stop halfway: cancelling does not stop it. */
  runToTheEnd(command: string, args: string[], options?: CommandOptions): Promise<RunCommandResult>
  throwIfCancelled(): void
}

/** The capture was stopped by a signal: nothing else is captured. */
export class CaptureCancelledError extends Error {
  override readonly name = "CaptureCancelledError"
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Runs `use`, then every cleanup in reverse order whatever happened. A SIGINT or a SIGTERM starts
 * the cleanups at once, whatever `use` is waiting for, and is always an error, also during the
 * cleanups. A cleanup that fails does not stop the others, and its failure is in the message.
 */
export async function withSession<T>(
  runner: CommandRunner,
  use: (session: CommandSession, onEnd: (cleanup: () => Promise<void>) => void) => Promise<T>,
): Promise<T> {
  const cancellation = new AbortController()
  const cancelled = new Promise<never>((_, reject) => {
    cancellation.signal.addEventListener("abort", () => reject(cancellation.signal.reason))
  })
  cancelled.catch(() => undefined)
  const cancel = (signal: NodeJS.Signals) =>
    cancellation.abort(new CaptureCancelledError(`capture cancelled by ${signal}`))
  process.on("SIGINT", cancel)
  process.on("SIGTERM", cancel)

  const throwIfCancelled = () => cancellation.signal.throwIfAborted()
  const execute = async (
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv | undefined,
    isolatedTimeoutMs: number,
    signal?: AbortSignal,
  ) => {
    const result = await runner
      .run(command, args, { env, streamOutput: false, isolatedTimeoutMs, signal })
      .catch((error: unknown) => {
        if (signal) throwIfCancelled()
        throw new Error(`${[command, ...args].join(" ")}: ${describe(error)}`, { cause: error })
      })
    if (result.exitCode !== 0) throw new CommandExecutionError(command, args, result)
    return result
  }
  const session: CommandSession = {
    throwIfCancelled,
    async run(command, args, { env, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
      throwIfCancelled()
      return execute(command, args, env, timeoutMs, cancellation.signal)
    },
    runToTheEnd: (command, args, { env, timeoutMs = CLEANUP_TIMEOUT_MS } = {}) =>
      execute(command, args, env, timeoutMs),
  }

  const cleanups: (() => Promise<void>)[] = []
  const failures: unknown[] = []
  let value: T | undefined
  try {
    value = await Promise.race([use(session, (cleanup) => cleanups.push(cleanup)), cancelled])
  } catch (error) {
    failures.push(error)
  }
  let failedCleanups = 0
  for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop())
    await cleanup().catch((error: unknown) => {
      failures.push(error)
      failedCleanups++
    })
  process.off("SIGINT", cancel)
  process.off("SIGTERM", cancel)

  if (failedCleanups > 0)
    throw new AggregateError(
      failures,
      `${failures.map(describe).join("; ")} (${failedCleanups} cleanup failed: something may still run)`,
    )
  throwIfCancelled()
  if (failures.length > 0) throw failures[0]
  return value as T
}

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * Takes a lock file that one process at a time can hold, and returns what gives it back. The lock
 * of a process that died is taken over. It refuses at once when someone holds it.
 */
export async function takeLock(path: string): Promise<() => Promise<void>> {
  await mkdir(dirname(path), { recursive: true })
  for (const isLastTry of [false, true]) {
    try {
      await writeFile(path, String(process.pid), { flag: "wx" })
      return () => rm(path, { force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    const holder = Number(await readFile(path, "utf8").catch(() => ""))
    // An empty file is a lock that is being written.
    if (isLastTry || !holder || isRunning(holder))
      throw new Error(`another capture holds ${path}${holder ? ` (process ${holder})` : ""}`)
    await rm(path, { force: true })
  }
  throw new Error(`cannot lock ${path}`)
}
