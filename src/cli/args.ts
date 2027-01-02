export type TargetPlatform = "all" | "ios" | "android"
export type ConcretePlatform = "ios" | "android"

const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export function parseTargetPlatform(value: string | undefined): TargetPlatform {
  const resolved = (value ?? "all").trim().toLowerCase()
  if (resolved === "all" || resolved === "ios" || resolved === "android") {
    return resolved
  }
  throw new Error(`Invalid platform "${value}". Expected one of: all, ios, android.`)
}

export function expandTargetPlatforms(platform: TargetPlatform): ConcretePlatform[] {
  if (platform === "all") {
    return ["ios", "android"]
  }
  return [platform]
}

export function parseRolloutPercentage(value: string | number | undefined): number | undefined {
  if (value === undefined || value === "") {
    return undefined
  }
  const num = typeof value === "number" ? value : Number(value)
  if (!Number.isInteger(num) || num < 1 || num > 99) {
    throw new Error(`Invalid rollout percentage "${value}". Must be an integer between 1 and 99.`)
  }
  return num
}

export function parseEnvEntries(entries: string[] | undefined): Record<string, string> {
  const parsed: Record<string, string> = {}
  if (!entries) {
    return parsed
  }

  for (const entry of entries) {
    const eqIndex = entry.indexOf("=")
    if (eqIndex <= 0) {
      throw new Error(`Invalid --env entry "${entry}". Expected KEY=VALUE format.`)
    }
    const key = entry.slice(0, eqIndex).trim()
    const value = entry.slice(eqIndex + 1)
    if (!VALID_ENV_KEY_RE.test(key)) {
      throw new Error(`Invalid environment variable name "${key}".`)
    }
    parsed[key] = value
  }

  return parsed
}

export function parsePositiveInt(
  value: string | number | undefined,
  flagName: string,
): number | undefined {
  if (value === undefined || value === "") {
    return undefined
  }
  const num = typeof value === "number" ? value : Number(value)
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`Invalid ${flagName} "${value}". Must be a positive integer.`)
  }
  return num
}

export function parseConcretePlatform(value: string | undefined): ConcretePlatform | undefined {
  if (value === undefined || value === "ios" || value === "android") {
    return value
  }
  throw new Error(`Invalid --platform "${value}". Expected one platform: "ios" or "android".`)
}
