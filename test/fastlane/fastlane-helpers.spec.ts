import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { resolve } from "node:path"

import { describe, expect, it } from "vitest"

import {
  getFastlaneHelpersPath,
  getFastlaneRootDir,
  getFastlaneTemplatesDir,
} from "../../src/fastlane/index.js"

describe("bundled Fastlane helpers", () => {
  it("resolves existing helper and template paths", () => {
    const rootDir = getFastlaneRootDir()
    const helperPath = getFastlaneHelpersPath()
    const templatesDir = getFastlaneTemplatesDir()

    expect(existsSync(rootDir)).toBe(true)
    expect(existsSync(helperPath)).toBe(true)
    expect(existsSync(resolve(templatesDir, "Fastfile"))).toBe(true)
    expect(existsSync(resolve(templatesDir, "Appfile"))).toBe(true)
    expect(existsSync(resolve(templatesDir, "Gemfile"))).toBe(true)
  })

  it("passes ruby syntax check when ruby is installed", () => {
    const helperPath = getFastlaneHelpersPath()
    const templatesDir = getFastlaneTemplatesDir()

    let rubyAvailable = true
    try {
      execFileSync("ruby", ["-v"], { stdio: "ignore" })
    } catch {
      rubyAvailable = false
    }

    if (!rubyAvailable) {
      return
    }

    expect(() => execFileSync("ruby", ["-c", helperPath], { stdio: "pipe" })).not.toThrow()
    expect(() =>
      execFileSync("ruby", ["-c", resolve(templatesDir, "Fastfile")], { stdio: "pipe" }),
    ).not.toThrow()
  })
})
