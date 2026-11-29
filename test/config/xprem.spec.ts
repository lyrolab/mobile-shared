import { describe, expect, it } from "vitest"

import {
  createXpremUpdatesConfig,
  normalizeXpremManifestUrl,
  withXpremUpdates,
  XPREM_DEFAULT_CODE_SIGNING_ALG,
  XPREM_DEFAULT_CODE_SIGNING_KEY_ID,
  XPREM_DEFAULT_RUNTIME_VERSION_POLICY,
} from "../../src/config/index.js"

describe("normalizeXpremManifestUrl", () => {
  it("appends /manifest to a base HTTPS xprem URL", () => {
    expect(normalizeXpremManifestUrl("https://ota.example.com")).toBe(
      "https://ota.example.com/manifest",
    )
    expect(normalizeXpremManifestUrl("https://ota.example.com/")).toBe(
      "https://ota.example.com/manifest",
    )
    expect(normalizeXpremManifestUrl("https://api.example.com/ota/")).toBe(
      "https://api.example.com/ota/manifest",
    )
  })

  it("keeps an existing /manifest suffix intact", () => {
    expect(normalizeXpremManifestUrl("https://ota.example.com/manifest")).toBe(
      "https://ota.example.com/manifest",
    )
    expect(normalizeXpremManifestUrl("https://ota.example.com/manifest/")).toBe(
      "https://ota.example.com/manifest",
    )
  })

  it("rejects hosted expo.dev domains", () => {
    expect(() => normalizeXpremManifestUrl("https://u.expo.dev/123")).toThrow(/expo\.dev/i)
    expect(() => normalizeXpremManifestUrl("https://expo.dev/manifest")).toThrow(/expo\.dev/i)
  })

  it("rejects insecure http URLs unless allowInsecureHttp is true", () => {
    expect(() => normalizeXpremManifestUrl("http://localhost:3000")).toThrow(/https:\/\//i)
    expect(normalizeXpremManifestUrl("http://localhost:3000", { allowInsecureHttp: true })).toBe(
      "http://localhost:3000/manifest",
    )
  })
})

describe("createXpremUpdatesConfig", () => {
  it("builds a complete signed xprem updates config with defaults", () => {
    const updates = createXpremUpdatesConfig({
      url: "https://ota.example.com",
      appId: "00000000-0000-0000-0000-000000000000",
      channel: "production",
      codeSigningCertificate: "./certs/xprem-public.pem",
    })

    expect(updates).toEqual({
      enabled: true,
      url: "https://ota.example.com/manifest",
      codeSigningCertificate: "./certs/xprem-public.pem",
      codeSigningMetadata: {
        keyid: XPREM_DEFAULT_CODE_SIGNING_KEY_ID,
        alg: XPREM_DEFAULT_CODE_SIGNING_ALG,
      },
      requestHeaders: {
        "expo-channel-name": "production",
        "expo-app-id": "00000000-0000-0000-0000-000000000000",
      },
      fallbackToCacheTimeout: 0,
      checkAutomatically: "ON_LOAD",
    })
  })

  it("returns { enabled: false } when disabled", () => {
    const updates = createXpremUpdatesConfig({
      enabled: false,
      url: "https://ota.example.com",
      appId: "00000000-0000-0000-0000-000000000000",
      channel: "development",
      codeSigningCertificate: "./certs/xprem-public.pem",
    })

    expect(updates).toEqual({ enabled: false })
  })

  it("supports branchSurfing header and extra headers without overriding required headers", () => {
    const updates = createXpremUpdatesConfig({
      url: "https://ota.example.com",
      appId: "app-123",
      channel: "preview",
      codeSigningCertificate: "./certs/public.pem",
      branchSurfing: true,
      extraHeaders: {
        "x-custom": "value",
        "expo-channel-name": "should-not-win",
      },
    })

    expect(updates.requestHeaders).toEqual({
      "x-custom": "value",
      "expo-channel-name": "preview",
      "expo-app-id": "app-123",
      "xprem-branch": "",
    })
  })

  it("omits code signing fields only when disableCodeSigning is true", () => {
    const updates = createXpremUpdatesConfig({
      url: "https://ota.example.com",
      appId: "app-123",
      channel: "preview",
      codeSigningCertificate: "",
      disableCodeSigning: true,
    })

    expect(updates.codeSigningCertificate).toBeUndefined()
    expect(updates.codeSigningMetadata).toBeUndefined()
  })

  it("requires codeSigningCertificate when signing is enabled", () => {
    expect(() =>
      createXpremUpdatesConfig({
        url: "https://ota.example.com",
        appId: "app-123",
        channel: "production",
        codeSigningCertificate: "   ",
      }),
    ).toThrow(/codeSigningCertificate/i)
  })
})

describe("withXpremUpdates", () => {
  it("merges updates and fingerprint runtimeVersion without mutating base config", () => {
    const base = {
      name: "Example App",
      slug: "example-app",
      version: "1.0.0",
    }

    const merged = withXpremUpdates(base, {
      url: "https://ota.example.com",
      appId: "app-123",
      channel: "production",
      codeSigningCertificate: "./certs/public.pem",
    })

    expect(base).not.toHaveProperty("updates")
    expect(merged.runtimeVersion).toEqual({ policy: XPREM_DEFAULT_RUNTIME_VERSION_POLICY })
    expect(merged.updates).toMatchObject({
      enabled: true,
      url: "https://ota.example.com/manifest",
    })
  })
})
