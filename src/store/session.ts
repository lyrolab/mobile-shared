import type { CommandRunner, RunCommandResult } from "../cli/runner.js"
import { CommandExecutionError } from "../cli/runner.js"

const COMMAND_TIMEOUT_MS = 120_000
const CLEANUP_TIMEOUT_MS = 60_000

export interface CommandSession {
  /** Runs a command to its end, within a time limit; rejects once the capture is cancelled. */
  run(command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<RunCommandResult>
  /** The same, for the commands that put things back: cancelling does not stop them. */
  cleanUp(command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<RunCommandResult>
  throwIfCancelled(): void
}

/**
 * Runs `use`, then every `cleanup` in reverse order whatever happened, a SIGINT or a SIGTERM
 * included. A cleanup that fails does not stop the others. What failed in `use` is thrown first;
 * failed cleanups are its `cause`, or thrown themselves when nothing else failed.
 */
export async function withSession<T>(
  runner: CommandRunner,
  use: (session: CommandSession, onEnd: (cleanup: () => Promise<void>) => void) => Promise<T>,
): Promise<T> {
  const cancellation = new AbortController()
  const cancel = (signal: NodeJS.Signals) =>
    cancellation.abort(new Error(`capture cancelled by ${signal}`))
  process.on("SIGINT", cancel)
  process.on("SIGTERM", cancel)

  const throwIfCancelled = () => cancellation.signal.throwIfAborted()
  const check = (command: string, args: string[], result: RunCommandResult) => {
    if (result.exitCode !== 0) throw new CommandExecutionError(command, args, result)
    return result
  }
  const session: CommandSession = {
    throwIfCancelled,
    async run(command, args, env) {
      throwIfCancelled()
      const result = await runner
        .run(command, args, {
          env,
          streamOutput: false,
          isolatedTimeoutMs: COMMAND_TIMEOUT_MS,
          signal: cancellation.signal,
        })
        .catch((error: unknown) => {
          throwIfCancelled()
          throw new Error(`${[command, ...args].join(" ")}: ${String(error)}`, { cause: error })
        })
      return check(command, args, result)
    },
    async cleanUp(command, args, env) {
      return check(
        command,
        args,
        await runner.run(command, args, {
          env,
          streamOutput: false,
          isolatedTimeoutMs: CLEANUP_TIMEOUT_MS,
        }),
      )
    },
  }

  const cleanups: (() => Promise<void>)[] = []
  let outcome: { value: T } | { error: unknown }
  try {
    outcome = { value: await use(session, (cleanup) => cleanups.push(cleanup)) }
  } catch (error) {
    outcome = { error }
  }
  const failures: unknown[] = []
  for (const cleanup of cleanups.reverse())
    await cleanup().catch((error: unknown) => failures.push(error))
  process.off("SIGINT", cancel)
  process.off("SIGTERM", cancel)

  if ("value" in outcome && failures.length === 0) return outcome.value
  const left = new AggregateError(failures, `cleanup failed: ${failures.map(String).join("; ")}`)
  if ("value" in outcome) throw left
  if (failures.length > 0 && outcome.error instanceof Error && !outcome.error.cause)
    outcome.error.cause = left
  throw outcome.error
}
