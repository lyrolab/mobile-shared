import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  formatOtaPublishSummary,
  parseEoasOutput,
  readUpdateMetadata,
  XPREM_UPDATE_METADATA_FILE,
} from "../../src/cli/index.js"

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe("OTA metadata & deduplication parsing", () => {
  it("reads emitted xprem-update-metadata.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mobile-shared-meta-"))
    tempDirs.push(dir)

    await writeFile(
      join(dir, XPREM_UPDATE_METADATA_FILE),
      JSON.stringify([
        {
          id: "11111111-1111-1111-1111-111111111111",
          platform: "ios",
          runtimeVersion: "abc123fingerprint",
          branch: "production",
          group: "group-uuid-1",
          message: "fix: header layout",
        },
      ]),
      "utf8",
    )

    const parsed = await readUpdateMetadata(dir)
    expect(parsed).toEqual([
      {
        id: "11111111-1111-1111-1111-111111111111",
        platform: "ios",
        runtimeVersion: "abc123fingerprint",
        branch: "production",
        group: "group-uuid-1",
        message: "fix: header layout",
      },
    ])
  })

  it("parses deduplication stats and unchanged platforms from eoas stdout", () => {
    const stdout = [
      "📊 ios: 3/20 files uploaded, 17 deduplicated (already on the server)",
      "⚠️ There is no change in the update for android, ignored...",
    ].join("\n")

    const parsed = parseEoasOutput(stdout)
    expect(parsed.deduplication).toEqual([
      {
        platform: "ios",
        uploadedFiles: 3,
        totalFiles: 20,
        deduplicatedFiles: 17,
      },
    ])
    expect(parsed.unchangedPlatforms).toEqual(["android"])
    expect(parsed.allUnchanged).toBe(false)
  })

  it("renders markdown summary with update IDs, runtime versions, and deduplication table", () => {
    const md = formatOtaPublishSummary({
      branch: "production",
      channel: "production",
      platform: "all",
      rolloutPercentage: 25,
      updates: [
        {
          id: "11111111-1111-1111-1111-111111111111",
          platform: "ios",
          runtimeVersion: "fp-ios-1",
          branch: "production",
          group: "group-1",
        },
      ],
      deduplication: [
        {
          platform: "ios",
          uploadedFiles: 2,
          deduplicatedFiles: 18,
          totalFiles: 20,
        },
      ],
      unchangedPlatforms: ["android"],
      sentryEnabled: true,
      sentryUploaded: true,
      dryRun: false,
    })

    expect(md).toContain("11111111-1111-1111-1111-111111111111")
    expect(md).toContain("fp-ios-1")
    expect(md).toContain("| ios | 2 | 18 | 20 |")
    expect(md).toContain("`25%`")
    expect(md).toContain("Uploaded")
    expect(md).toContain("`android`")
  })
})
