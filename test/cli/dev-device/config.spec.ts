import { describe, expect, it } from "vitest"

import { validateDevDeviceConfig } from "../../../src/cli/index.js"

const minimal = { slug: "example", appId: "com.example.app.dev" }

describe("validateDevDeviceConfig", () => {
  it("fills the defaults", () => {
    expect(
      validateDevDeviceConfig({
        ...minimal,
        build: { workflow: "dev-client.yaml", sourcePaths: ["mobile"] },
        backend: { runtimeFile: ".dev/runtime.json", portPath: "api.port" },
      }),
    ).toEqual({
      slug: "example",
      appId: { ios: "com.example.app.dev", android: "com.example.app.dev" },
      env: {},
      artifactsUrl: "dev-clients",
      build: {
        workflow: "dev-client.yaml",
        sourcePaths: ["mobile"],
        defaultBranch: "main",
        pushCommand: ["git", "push"],
      },
      backend: {
        runtimeFile: ".dev/runtime.json",
        portPath: "api.port",
        originPath: undefined,
        env: {},
        sharedPorts: [],
      },
    })
  })

  it.each([
    [{}, `"slug" must be a non-empty string`],
    [{ ...minimal, slug: "a b" }, `"slug" must be the slug`],
    [{ slug: "example", appId: { ios: "a" } }, `"appId.android" must be a non-empty string`],
    [{ ...minimal, env: { A: 1 } }, `"env.A" must be a string`],
    [{ ...minimal, build: { workflow: "x" } }, `"build.sourcePaths" must be a non-empty array`],
    [
      { ...minimal, backend: { runtimeFile: "a", portPath: "b", sharedPorts: ["1"] } },
      `"backend.sharedPorts[0]" must be a port number`,
    ],
  ])("rejects %j", (raw, message) => {
    expect(() => validateDevDeviceConfig(raw)).toThrow(message)
  })
})
