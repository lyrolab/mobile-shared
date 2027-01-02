import { spawn } from "node:child_process"

export interface RunCommandOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  streamOutput?: boolean
  /** Kills the command; the promise rejects once the process is gone. */
  signal?: AbortSignal
  /**
   * Runs the command in its own process group, out of reach of the signals of the terminal.
   * After this many milliseconds the whole group is killed and the promise rejects.
   */
  isolatedTimeoutMs?: number
}

export interface RunCommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface CommandRunner {
  run(command: string, args: string[], options?: RunCommandOptions): Promise<RunCommandResult>
}

export class CommandExecutionError extends Error {
  readonly command: string
  readonly args: string[]
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string

  constructor(command: string, args: string[], result: RunCommandResult) {
    const rendered = [command, ...args].join(" ")
    super(`Command failed with exit code ${result.exitCode}: ${rendered}`)
    this.name = "CommandExecutionError"
    this.command = command
    this.args = args
    this.exitCode = result.exitCode
    this.stdout = result.stdout
    this.stderr = result.stderr
  }
}

function killGroup(leaderPid: number): void {
  try {
    process.kill(-leaderPid, "SIGKILL")
  } catch (error) {
    // macOS answers EPERM for a group whose processes have all ended.
    const { code } = error as NodeJS.ErrnoException
    if (code !== "ESRCH" && code !== "EPERM") throw error
  }
}

export function createSpawnCommandRunner(): CommandRunner {
  return {
    run(
      command: string,
      args: string[],
      options: RunCommandOptions = {},
    ): Promise<RunCommandResult> {
      return new Promise((resolvePromise, rejectPromise) => {
        const { isolatedTimeoutMs } = options
        const isolated = isolatedTimeoutMs !== undefined
        const child = spawn(command, args, {
          cwd: options.cwd,
          env: options.env ?? process.env,
          stdio: [isolated ? "ignore" : "inherit", "pipe", "pipe"],
          signal: options.signal,
          detached: isolated,
        })
        let abortError: Error | undefined

        const timer = isolated
          ? setTimeout(() => {
              if (child.pid !== undefined) killGroup(child.pid)
              // A descendant that left the group can still hold the pipes open.
              child.stdout?.destroy()
              child.stderr?.destroy()
              rejectPromise(new Error(`no answer after ${isolatedTimeoutMs / 1000} s`))
            }, isolatedTimeoutMs)
          : undefined

        const stdoutChunks: string[] = []
        const stderrChunks: string[] = []
        const shouldStream = options.streamOutput ?? true

        child.stdout?.on("data", (chunk: Buffer) => {
          const text = chunk.toString("utf8")
          stdoutChunks.push(text)
          if (shouldStream) {
            process.stdout.write(text)
          }
        })

        child.stderr?.on("data", (chunk: Buffer) => {
          const text = chunk.toString("utf8")
          stderrChunks.push(text)
          if (shouldStream) {
            process.stderr.write(text)
          }
        })

        child.on("error", (error) => {
          if (child.pid === undefined) clearTimeout(timer)
          if (error.name === "AbortError" && child.pid !== undefined) {
            abortError = error
            if (isolated) killGroup(child.pid)
            return
          }
          rejectPromise(error)
        })

        child.on("close", (code) => {
          clearTimeout(timer)
          if (abortError) {
            rejectPromise(abortError)
            return
          }
          resolvePromise({
            exitCode: code ?? 1,
            stdout: stdoutChunks.join(""),
            stderr: stderrChunks.join(""),
          })
        })
      })
    },
  }
}

export async function runOrThrow(
  runner: CommandRunner,
  command: string,
  args: string[],
  options?: RunCommandOptions,
): Promise<RunCommandResult> {
  const result = await runner.run(command, args, options)
  if (result.exitCode !== 0) {
    throw new CommandExecutionError(command, args, result)
  }
  return result
}
