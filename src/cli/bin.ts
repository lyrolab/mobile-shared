#!/usr/bin/env node
import { runCli } from "./index.js"

runCli(process.argv.slice(2))
  .then((exitCode) => {
    process.exitCode = exitCode
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`mobile-shared error: ${message}`)
    process.exitCode = 1
  })
