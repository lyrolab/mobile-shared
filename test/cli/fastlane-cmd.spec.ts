import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { resolveFastlaneInvocation } from "../../src/cli/index.js"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("resolveFastlaneInvocation", () => {
  it("defaults to bundle exec fastlane when root Gemfile exists", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mobile-shared-fl-root-"))
    tempDirs.push(cwd)
    await writeFile(join(cwd, "Gemfile"), 'gem "fastlane"\n', "utf8")

    const invocation = resolveFastlaneInvocation(cwd, ["ios", "build"], {})
    expect(invocation.command).toBe("bundle")
    expect(invocation.args).toEqual(["exec", "fastlane", "ios", "build"])
    expect(invocation.env.BUNDLE_GEMFILE).toBeUndefined()
  })

  it("auto-sets BUNDLE_GEMFILE when only fastlane/Gemfile exists", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mobile-shared-fl-sub-"))
    tempDirs.push(cwd)
    await mkdir(join(cwd, "fastlane"), { recursive: true })
    await writeFile(join(cwd, "fastlane", "Gemfile"), 'gem "fastlane"\n', "utf8")

    const invocation = resolveFastlaneInvocation(cwd, ["android", "submit"], {})
    expect(invocation.command).toBe("bundle")
    expect(invocation.args).toEqual(["exec", "fastlane", "android", "submit"])
    expect(invocation.env.BUNDLE_GEMFILE).toBe(join(cwd, "fastlane", "Gemfile"))
  })

  it("honors MOBILE_SHARED_FASTLANE_BIN for non-Bundler environments", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mobile-shared-fl-bin-"))
    tempDirs.push(cwd)

    const invocation = resolveFastlaneInvocation(cwd, ["ios", "submit"], {
      MOBILE_SHARED_FASTLANE_BIN: "fastlane",
    })
    expect(invocation.command).toBe("fastlane")
    expect(invocation.args).toEqual(["ios", "submit"])
  })
})
