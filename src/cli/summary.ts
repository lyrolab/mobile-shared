import { appendFile, mkdir } from "node:fs/promises"
import { dirname } from "node:path"

export async function appendStepSummary(
  markdown: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const summaryPath = env.GITHUB_STEP_SUMMARY?.trim()
  if (!summaryPath) {
    return false
  }

  await mkdir(dirname(summaryPath), { recursive: true })
  const normalized = markdown.endsWith("\n") ? markdown : `${markdown}\n`
  await appendFile(summaryPath, `${normalized}\n`, "utf8")
  return true
}
