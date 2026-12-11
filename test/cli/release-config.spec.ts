import { describe, expect, it } from "vitest"

import { defineMobileReleaseConfig, validateMobileReleaseConfig } from "../../src/cli/index.js"

describe("validateMobileReleaseConfig", () => {
  it("accepts a valid self-hosted Fastlane release configuration", () => {
    const config = defineMobileReleaseConfig({
      appName: "ExampleApp",
      ios: { matchGitUrl: "git@github.com:example-org/certs.git", teamId: "ABCDE12345" },
      channels: {
        preview: {
          env: { APP_VARIANT: "preview" },
          ios: {
            bundleIdentifier: "com.example.app.preview",
            scheme: "ExampleAppPreview",
            workspace: "ios/ExampleAppPreview.xcworkspace",
            waitForProcessing: true,
          },
          android: {
            applicationId: "com.example.app.preview",
            track: "internal",
          },
        },
      },
    })

    expect(config.outputDir).toBe("build/releases")
    expect(config.channels.preview?.ios?.uploader).toBe("pilot")
    expect(config.channels.preview?.ios?.waitForProcessing).toBe(true)
    expect(config.channels.preview?.android?.gradleTask).toBe("bundleRelease")
  })

  it("rejects non-boolean waitForProcessing on iOS channel config", () => {
    expect(() =>
      validateMobileReleaseConfig({
        appName: "ExampleApp",
        channels: {
          preview: {
            ios: {
              bundleIdentifier: "com.example.app.preview",
              scheme: "ExampleAppPreview",
              workspace: "ios/ExampleAppPreview.xcworkspace",
              waitForProcessing: "yes",
            },
          },
        },
      }),
    ).toThrow(/waitForProcessing.*boolean/i)
  })

  it("rejects EAS / expo.dev cloud fields", () => {
    expect(() =>
      validateMobileReleaseConfig({
        appName: "ExampleApp",
        eas: { projectId: "123" },
        channels: {
          production: {
            android: { applicationId: "com.example.app" },
          },
        },
      }),
    ).toThrow(/expo\.dev/i)
  })

  it("accepts optional iOS extension targets and rejects invalid or duplicate entries", () => {
    const config = defineMobileReleaseConfig({
      appName: "ExampleApp",
      channels: {
        preview: {
          ios: {
            bundleIdentifier: "com.example.app",
            scheme: "ExampleApp",
            workspace: "ios/ExampleApp.xcworkspace",
            extensions: [
              { target: "ExampleWidget", bundleIdentifier: "com.example.app.ExampleWidget" },
            ],
          },
        },
      },
    })

    expect(config.channels.preview?.ios?.extensions).toEqual([
      { target: "ExampleWidget", bundleIdentifier: "com.example.app.ExampleWidget" },
    ])

    expect(() =>
      validateMobileReleaseConfig({
        appName: "ExampleApp",
        channels: {
          preview: {
            ios: {
              bundleIdentifier: "com.example.app",
              scheme: "ExampleApp",
              workspace: "ios/ExampleApp.xcworkspace",
              extensions: [{ target: "ExampleWidget", bundleIdentifier: "com.example.app" }],
            },
          },
        },
      }),
    ).toThrow(/duplicate iOS bundleIdentifier/i)

    expect(() =>
      validateMobileReleaseConfig({
        appName: "ExampleApp",
        channels: {
          preview: {
            ios: {
              bundleIdentifier: "com.example.app",
              scheme: "ExampleApp",
              workspace: "ios/ExampleApp.xcworkspace",
              extensions: [
                { target: "ExampleWidget", bundleIdentifier: "com.example.app.a" },
                { target: "ExampleWidget", bundleIdentifier: "com.example.app.b" },
              ],
            },
          },
        },
      }),
    ).toThrow(/duplicate iOS extension target/i)
  })

  it("rejects channels with neither ios nor android config", () => {
    expect(() =>
      validateMobileReleaseConfig({
        appName: "ExampleApp",
        channels: { production: {} },
      }),
    ).toThrow(/at least one platform/i)
  })
})
