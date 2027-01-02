import type { CommandRunner, RunCommandOptions } from "../runner.js"

/** Runs a command and returns its stdout; a failure carries the command's own output. */
export async function runForOutput(
  runner: CommandRunner,
  command: string,
  args: string[],
  options: RunCommandOptions = {},
): Promise<string> {
  const result = await runner.run(command, args, { streamOutput: false, ...options })
  if (result.exitCode !== 0) {
    const output = (result.stderr || result.stdout).trim()
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.exitCode})${output ? `:\n${output}` : ""}`,
    )
  }
  return result.stdout
}
