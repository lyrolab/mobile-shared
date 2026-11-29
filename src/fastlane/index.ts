import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const currentDir = dirname(fileURLToPath(import.meta.url))
// In built output (`dist/fastlane/index.js`) and source (`src/fastlane/index.ts`),
// package root is always two levels up.
const packageRoot = resolve(currentDir, "..", "..")

export function getFastlaneRootDir(): string {
  return resolve(packageRoot, "fastlane")
}

export function getFastlaneHelpersPath(): string {
  return resolve(getFastlaneRootDir(), "lib", "mobile_shared.rb")
}

export function getFastlaneTemplatesDir(): string {
  return resolve(getFastlaneRootDir(), "templates")
}
