import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { afterAll, beforeAll, expect, it } from "vitest"

const bin = (name: string) => resolve("node_modules/.bin", name)
let root: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "lint-preset-"))
  const dist = join(root, "package")
  execFileSync(bin("tsc"), ["-p", "tsconfig.build.json", "--outDir", dist])
  writeFileSync(join(dist, "package.json"), `{ "type": "module" }`)

  const app = join(root, "app")
  mkdirSync(app)
  const preset = pathToFileURL(join(dist, "lint/index.js")).href
  writeFileSync(
    join(app, "oxlint.config.mjs"),
    `import { lyrolabMobileOxlint } from "${preset}"
export default { extends: [lyrolabMobileOxlint] }`,
  )
  const screen = (style: string) => `import { Link } from "expo-router"
export const Row = () => <Link href="/" asChild><Pressable style={${style}} /></Link>\n`
  writeFileSync(join(app, "array.tsx"), screen("[a, b]"))
  writeFileSync(
    join(app, "shadowed.tsx"),
    `import { Link } from "expo-router"
export const Row = ({ Link }) => <Link asChild><Pressable style={[a]} /></Link>\n`,
  )
  writeFileSync(join(app, "flat.tsx"), screen("StyleSheet.flatten([a, b])"))
}, 60_000)

afterAll(() => rmSync(root, { recursive: true, force: true }))

it("loads in Oxlint through `extends` and reports the array", () => {
  const result = spawnSync(bin("oxlint"), ["-c", "oxlint.config.mjs", "--format", "json"], {
    cwd: join(root, "app"),
    encoding: "utf8",
  })

  const { diagnostics } = JSON.parse(result.stdout) as {
    diagnostics: { code: string; filename: string }[]
  }
  const own = diagnostics.filter(({ code }) => code.startsWith("lyrolab-mobile"))
  expect(own.map(({ code, filename }) => [code, filename])).toEqual([
    ["lyrolab-mobile(no-as-child-style-array)", "array.tsx"],
  ])
  expect(result.status).toBe(1)
})
