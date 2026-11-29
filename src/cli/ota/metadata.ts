import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"

import { XPREM_UPDATE_METADATA_FILE } from "./constants.js"

export interface PublishedUpdateMetadata {
  id: string
  platform: string
  runtimeVersion: string
  branch: string
  group?: string
  message?: string
}

export interface PlatformDeduplicationStats {
  platform: string
  uploadedFiles: number
  totalFiles: number
  deduplicatedFiles: number
}

export interface ParsedEoasOutput {
  deduplication: PlatformDeduplicationStats[]
  unchangedPlatforms: string[]
  allUnchanged: boolean
}

const DEDUP_LINE_RE = /([a-zA-Z0-9_-]+):\s*(\d+)\/(\d+)\s+files uploaded,\s*(\d+)\s+deduplicated/i

const UNCHANGED_PLATFORM_RE = /no change in the update for\s+([a-zA-Z0-9_-]+)/i

const ALL_UNCHANGED_RE = /No changes found in the update,\s*nothing to deploy/i

export async function readUpdateMetadata(outputDir: string): Promise<PublishedUpdateMetadata[]> {
  const metadataPath = resolve(outputDir, XPREM_UPDATE_METADATA_FILE)
  if (!existsSync(metadataPath)) {
    return []
  }

  const raw = await readFile(metadataPath, "utf8")
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(
      `Failed to parse ${metadataPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }

  if (!Array.isArray(parsed)) {
    throw new Error(`Expected ${XPREM_UPDATE_METADATA_FILE} to contain a JSON array.`)
  }

  return parsed.map((entry, index): PublishedUpdateMetadata => {
    if (typeof entry !== "object" || entry === null) {
      throw new Error(`Invalid metadata item at index ${index} in ${XPREM_UPDATE_METADATA_FILE}.`)
    }
    const record = entry as Record<string, unknown>
    if (
      typeof record.id !== "string" ||
      typeof record.platform !== "string" ||
      typeof record.runtimeVersion !== "string" ||
      typeof record.branch !== "string"
    ) {
      throw new Error(
        `Missing required fields (id, platform, runtimeVersion, branch) at index ${index} in ${XPREM_UPDATE_METADATA_FILE}.`,
      )
    }

    return {
      id: record.id,
      platform: record.platform,
      runtimeVersion: record.runtimeVersion,
      branch: record.branch,
      group: typeof record.group === "string" ? record.group : undefined,
      message: typeof record.message === "string" ? record.message : undefined,
    }
  })
}

export function parseEoasOutput(output: string): ParsedEoasOutput {
  const deduplication: PlatformDeduplicationStats[] = []
  const unchangedSet = new Set<string>()
  let allUnchanged = false

  for (const line of output.split(/\r?\n/)) {
    const dedupMatch = DEDUP_LINE_RE.exec(line)
    if (dedupMatch) {
      const platform = dedupMatch[1]
      const uploadedFiles = Number(dedupMatch[2])
      const totalFiles = Number(dedupMatch[3])
      const deduplicatedFiles = Number(dedupMatch[4])
      if (platform) {
        deduplication.push({
          platform,
          uploadedFiles,
          totalFiles,
          deduplicatedFiles,
        })
      }
      continue
    }

    const unchangedMatch = UNCHANGED_PLATFORM_RE.exec(line)
    if (unchangedMatch?.[1]) {
      unchangedSet.add(unchangedMatch[1])
    }

    if (ALL_UNCHANGED_RE.test(line)) {
      allUnchanged = true
    }
  }

  return {
    deduplication,
    unchangedPlatforms: [...unchangedSet],
    allUnchanged,
  }
}

export interface FormatOtaPublishSummaryInput {
  branch: string
  channel?: string
  platform: string
  rolloutPercentage?: number
  updates: PublishedUpdateMetadata[]
  deduplication: PlatformDeduplicationStats[]
  unchangedPlatforms: string[]
  sentryEnabled: boolean
  sentryUploaded: boolean
  dryRun: boolean
}

export function formatOtaPublishSummary(input: FormatOtaPublishSummaryInput): string {
  const lines: string[] = []
  lines.push(`## Mobile OTA Publish${input.dryRun ? " (Dry Run)" : ""}`)
  lines.push("")
  lines.push(`- **Branch:** \`${input.branch}\``)
  if (input.channel) {
    lines.push(`- **Channel:** \`${input.channel}\``)
  }
  lines.push(`- **Platform:** \`${input.platform}\``)
  if (input.rolloutPercentage !== undefined) {
    lines.push(`- **Rollout:** \`${input.rolloutPercentage}%\``)
  }
  lines.push(
    `- **Sentry sourcemaps:** ${
      input.sentryEnabled
        ? input.sentryUploaded
          ? "Uploaded"
          : "Skipped (no new updates)"
        : "Disabled"
    }`,
  )

  const publishGroup = input.updates.find((u) => u.group)?.group
  if (publishGroup) {
    lines.push(`- **Publish group:** \`${publishGroup}\``)
  }

  lines.push("")

  if (input.updates.length > 0) {
    lines.push("### Published Updates")
    lines.push("")
    lines.push("| Platform | Update ID | Runtime Version | Branch |")
    lines.push("| --- | --- | --- | --- |")
    for (const update of input.updates) {
      lines.push(
        `| ${update.platform} | \`${update.id}\` | \`${update.runtimeVersion}\` | \`${update.branch}\` |`,
      )
    }
    lines.push("")
  } else if (!input.dryRun) {
    lines.push("_No new updates published (all platforms unchanged or server omitted metadata)._")
    lines.push("")
  }

  if (input.deduplication.length > 0) {
    lines.push("### Asset Deduplication")
    lines.push("")
    lines.push("| Platform | Uploaded | Deduplicated | Total |")
    lines.push("| --- | ---: | ---: | ---: |")
    for (const stat of input.deduplication) {
      lines.push(
        `| ${stat.platform} | ${stat.uploadedFiles} | ${stat.deduplicatedFiles} | ${stat.totalFiles} |`,
      )
    }
    lines.push("")
  }

  if (input.unchangedPlatforms.length > 0) {
    lines.push(`### Unchanged Platforms`)
    lines.push("")
    lines.push(input.unchangedPlatforms.map((p) => `- \`${p}\``).join("\n"))
    lines.push("")
  }

  return lines.join("\n")
}

export function formatOtaRollbackSummary(input: {
  branch: string
  platform: string
  serverUrl?: string
  dryRun: boolean
}): string {
  const lines = [
    `## Mobile OTA Rollback${input.dryRun ? " (Dry Run)" : ""}`,
    "",
    `- **Branch:** \`${input.branch}\``,
    `- **Platform:** \`${input.platform}\``,
  ]
  if (input.serverUrl) {
    lines.push(`- **Server URL:** \`${input.serverUrl}\``)
  }
  lines.push("")
  return lines.join("\n")
}
