import { existsSync } from "node:fs"
import { resolve } from "node:path"

export interface ResolvedFastlaneInvocation {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
}

export function resolveFastlaneInvocation(
  cwd: string,
  fastlaneArgs: string[],
  env: NodeJS.ProcessEnv,
): ResolvedFastlaneInvocation {
  const overrideBin = env.MOBILE_SHARED_FASTLANE_BIN?.trim()
  if (overrideBin) {
    const parts = overrideBin.split(/\s+/).filter(Boolean)
    const [command, ...prefixArgs] = parts
    if (command) {
      return {
        command,
        args: [...prefixArgs, ...fastlaneArgs],
        env,
      }
    }
  }

  const nextEnv: NodeJS.ProcessEnv = { ...env }
  if (
    !nextEnv.BUNDLE_GEMFILE &&
    !existsSync(resolve(cwd, "Gemfile")) &&
    existsSync(resolve(cwd, "fastlane", "Gemfile"))
  ) {
    nextEnv.BUNDLE_GEMFILE = resolve(cwd, "fastlane", "Gemfile")
  }

  return {
    command: "bundle",
    args: ["exec", "fastlane", ...fastlaneArgs],
    env: nextEnv,
  }
}
