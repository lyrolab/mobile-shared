import { chmodSync, existsSync } from "node:fs"
import { resolve } from "node:path"

const binPath = resolve("dist/cli/bin.js")
if (existsSync(binPath)) {
  chmodSync(binPath, 0o755)
}
