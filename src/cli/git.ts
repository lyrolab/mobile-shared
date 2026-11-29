import type { CommandRunner } from "./runner.js"

export interface GitMetadata {
  commitSha: string
  branch: string
}

export async function assertCleanGitTree(cwd: string, runner: CommandRunner): Promise<void> {
  const result = await runner.run("git", ["status", "--porcelain"], {
    cwd,
    streamOutput: false,
  })

  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to inspect git working tree in "${cwd}": ${result.stderr.trim() || `exit ${result.exitCode}`}`,
    )
  }

  const dirtyLines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  if (dirtyLines.length > 0) {
    const preview = dirtyLines.slice(0, 10).join("\n  ")
    const suffix = dirtyLines.length > 10 ? `\n  ...and ${dirtyLines.length - 10} more` : ""
    throw new Error(
      `Git working tree is dirty. Commit or stash changes first (or pass --allow-dirty for local testing):\n  ${preview}${suffix}`,
    )
  }
}

export async function getGitMetadata(cwd: string, runner: CommandRunner): Promise<GitMetadata> {
  const shaResult = await runner.run("git", ["rev-parse", "HEAD"], {
    cwd,
    streamOutput: false,
  })
  if (shaResult.exitCode !== 0) {
    throw new Error(
      `Failed to resolve git commit SHA in "${cwd}": ${shaResult.stderr.trim() || `exit ${shaResult.exitCode}`}`,
    )
  }

  const branchResult = await runner.run("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd,
    streamOutput: false,
  })
  const branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : "HEAD"

  return {
    commitSha: shaResult.stdout.trim(),
    branch,
  }
}
