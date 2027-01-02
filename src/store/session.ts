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

export type RunToItsEnd = (
  command: string,
  args: string[],
  options?: CommandOptions,
) => Promise<RunCommandResult>

/** Every command has a time limit. Nothing new starts once the capture is cancelled. */
export interface CommandSession {
  /** Runs a command that cancelling the capture stops. */
  run: RunToItsEnd
  /** Runs a command that must not stop halfway: the cleanups wait for it. */
  runWhole: RunToItsEnd
  throwIfCancelled(): void
  /** Registers what puts things back; its own commands run even after a cancellation. */
  onEnd(cleanup: (run: RunToItsEnd) => Promise<unknown>): void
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
  use: (session: CommandSession) => Promise<T>,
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
  const runInCleanup: RunToItsEnd = (command, args, options = {}) =>
    execute(command, args, options.env, options.timeoutMs ?? CLEANUP_TIMEOUT_MS)
  const whole = new Set<Promise<unknown>>()
  const cleanups: ((run: RunToItsEnd) => Promise<unknown>)[] = []
  let ended = false
  const session: CommandSession = {
    throwIfCancelled,
    async run(command, args, { env, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
      throwIfCancelled()
      return execute(command, args, env, timeoutMs, cancellation.signal)
    },
    async runWhole(command, args, options) {
      throwIfCancelled()
      const running = runInCleanup(command, args, options)
      whole.add(running)
      return running.finally(() => whole.delete(running))
    },
    onEnd(cleanup) {
      // What a cancelled capture was still taking is given back at once.
      if (ended) cleanup(runInCleanup).catch(() => undefined)
      else cleanups.push(cleanup)
    },
  }

  const failures: unknown[] = []
  let value: T | undefined
  try {
    value = await Promise.race([use(session), cancelled])
  } catch (error) {
    failures.push(error)
  }
  await Promise.allSettled(whole)
  let failedCleanups = 0
  for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop())
    await cleanup(runInCleanup).catch((error: unknown) => {
      failures.push(error)
      failedCleanups++
    })
  ended = true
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

export const isRunning = (pid: number | undefined): boolean => {
  // 0 would be this process group.
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export interface Lock {
  release(): Promise<void>
  /** The process that held it died, and may have left what the lock protects. */
  isTakenOver: boolean
}

/**
 * Takes a lock file that one process at a time can hold. The lock of a process that died is taken
 * over. It refuses at once when someone holds it.
 */
export async function takeLock(path: string): Promise<Lock> {
  await mkdir(dirname(path), { recursive: true })
  for (const isLastTry of [false, true]) {
    try {
      await writeFile(path, String(process.pid), { flag: "wx" })
      return { release: () => rm(path, { force: true }), isTakenOver: isLastTry }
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
