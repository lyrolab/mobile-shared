import type { ConcretePlatform } from "../args.js"
import type { CommandRunner, RunCommandOptions } from "../runner.js"
import { runForOutput } from "./commands.js"
import type { DevDeviceBuildConfig } from "./config.js"

const RUN_LOOKUP_ATTEMPTS = 30
const RUN_LOOKUP_INTERVAL_MS = 5000

export interface RemoteBuildInput {
  platform: ConcretePlatform
  fingerprint: string
  build: DevDeviceBuildConfig
  runner: CommandRunner
  commandOptions: RunCommandOptions
  sleep: (ms: number) => Promise<void>
  log: (message: string) => void
}

async function assertSourcesCommitted({ build, runner, commandOptions }: RemoteBuildInput) {
  const changes = await runForOutput(
    runner,
    "git",
    ["status", "--porcelain", "--", ...build.sourcePaths],
    commandOptions,
  )
  if (changes.trim() !== "") {
    throw new Error(
      `The build uses the pushed commit, not your working tree. Commit these changes first:\n${changes.trimEnd()}`,
    )
  }
}

async function readFeatureBranch({ build, runner, commandOptions }: RemoteBuildInput) {
  const branch = (
    await runForOutput(runner, "git", ["rev-parse", "--abbrev-ref", "HEAD"], commandOptions)
  ).trim()
  if (branch === "HEAD" || branch === build.defaultBranch) {
    throw new Error(`Build from a feature branch, not ${branch}`)
  }
  return branch
}

async function pushBranch(
  { build, runner, commandOptions, log }: RemoteBuildInput,
  branch: string,
) {
  const head = (await runForOutput(runner, "git", ["rev-parse", "HEAD"], commandOptions)).trim()
  const remote = await runForOutput(
    runner,
    "git",
    ["ls-remote", "origin", `refs/heads/${branch}`],
    commandOptions,
  )
  if (remote.startsWith(head)) return
  log(`Pushing ${branch} for the build`)
  const [command = "git", ...args] = build.pushCommand
  await runForOutput(runner, command, [...args, "origin", `HEAD:${branch}`], {
    ...commandOptions,
    streamOutput: true,
  })
}

async function findDispatchedRun(
  { build, runner, commandOptions, sleep }: RemoteBuildInput,
  branch: string,
  dispatchedAt: string,
): Promise<number> {
  for (let attempt = 0; attempt < RUN_LOOKUP_ATTEMPTS; attempt += 1) {
    await sleep(RUN_LOOKUP_INTERVAL_MS)
    const output = await runForOutput(
      runner,
      "gh",
      [
        "run",
        "list",
        "--workflow",
        build.workflow,
        "--branch",
        branch,
        "--event",
        "workflow_dispatch",
        "--limit",
        "5",
        "--json",
        "databaseId,createdAt",
      ],
      commandOptions,
    )
    const runs = JSON.parse(output) as { databaseId: number; createdAt: string }[]
    const run = runs.find(({ createdAt }) => createdAt >= dispatchedAt)
    if (run) return run.databaseId
  }
  throw new Error(`The dispatched run of ${build.workflow} did not appear`)
}

/** Builds the development client of the current commit in the configured workflow. */
export async function runRemoteBuild(input: RemoteBuildInput): Promise<void> {
  const { platform, fingerprint, build, runner, commandOptions, log } = input
  await assertSourcesCommitted(input)
  const branch = await readFeatureBranch(input)
  await pushBranch(input, branch)
  // `createdAt` has second precision.
  const dispatchedAt = new Date().toISOString().slice(0, 19)
  await runForOutput(
    runner,
    "gh",
    [
      "workflow",
      "run",
      build.workflow,
      "--ref",
      branch,
      "-f",
      `platform=${platform}`,
      "-f",
      `fingerprint=${fingerprint}`,
    ],
    commandOptions,
  )
  log(`Dispatched ${build.workflow} for ${platform} ${fingerprint}; waiting for the run`)
  const runId = await findDispatchedRun(input, branch, dispatchedAt)
  await runForOutput(runner, "gh", ["run", "watch", String(runId), "--exit-status"], {
    ...commandOptions,
    streamOutput: true,
  })
}
