export const XPREM_DEFAULT_CODE_SIGNING_KEY_ID = "main"
export const XPREM_DEFAULT_CODE_SIGNING_ALG = "rsa-v1_5-sha256"
export const XPREM_DEFAULT_RUNTIME_VERSION_POLICY = "fingerprint"

export type ExpoUpdatesCheckAutomatically = "ON_LOAD" | "ON_ERROR_RECOVERY" | "WIFI_ONLY" | "NEVER"

export interface XpremCodeSigningMetadata {
  keyid: string
  alg: string
}

export interface XpremExpoUpdatesConfig {
  enabled: boolean
  url?: string
  codeSigningCertificate?: string
  codeSigningMetadata?: XpremCodeSigningMetadata
  requestHeaders?: Record<string, string>
  fallbackToCacheTimeout?: number
  checkAutomatically?: ExpoUpdatesCheckAutomatically
}

export interface XpremUpdatesConfigOptions {
  /**
   * Self-hosted xprem server base URL (e.g. `https://ota.example.com`)
   * or full manifest endpoint (e.g. `https://ota.example.com/manifest`).
   */
  url: string
  /**
   * xprem application identifier sent as the `expo-app-id` header.
   */
  appId: string
  /**
   * Release channel name sent as the `expo-channel-name` header.
   */
  channel: string
  /**
   * Path to the embedded public PEM certificate used to verify update signatures.
   */
  codeSigningCertificate: string
  /**
   * Set to `false` to disable OTA updates (for example in local development variants).
   * Defaults to `true`.
   */
  enabled?: boolean
  /**
   * Code signing key identifier. Defaults to `"main"`.
   */
  keyid?: string
  /**
   * Code signing algorithm. Defaults to `"rsa-v1_5-sha256"`.
   */
  alg?: string
  /**
   * Omit code signing fields (useful only when explicitly testing unsigned local dev builds).
   * Defaults to `false`.
   */
  disableCodeSigning?: boolean
  /**
   * Launch timeout in ms. Defaults to `0` so app launch never blocks on network.
   */
  fallbackToCacheTimeout?: number
  /**
   * Native check policy. Defaults to `"ON_LOAD"` (non-blocking with `fallbackToCacheTimeout: 0`).
   * Set to `"NEVER"` if JS runtime helpers exclusively drive update checks.
   */
  checkAutomatically?: ExpoUpdatesCheckAutomatically
  /**
   * Enable xprem branch-surfing header (`xprem-branch`).
   * Pass `true` to declare an empty header or a string to pin a specific branch.
   */
  branchSurfing?: boolean | string
  /**
   * Additional custom request headers merged alongside `expo-channel-name` and `expo-app-id`.
   */
  extraHeaders?: Record<string, string>
  /**
   * Allow `http://` URLs (for local server testing only). Defaults to `false`.
   */
  allowInsecureHttp?: boolean
}

export interface ExpoConfigLike {
  updates?: Record<string, unknown>
  runtimeVersion?: string | { policy: string }
  [key: string]: unknown
}

export interface WithXpremUpdatesOptions extends XpremUpdatesConfigOptions {
  /**
   * Override the default `{ policy: "fingerprint" }` runtimeVersion configuration.
   */
  runtimeVersion?: string | { policy: string }
}

function isDisallowedHostedExpoDomain(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === "expo.dev" || lower.endsWith(".expo.dev")
}

export function normalizeXpremManifestUrl(
  rawUrl: string,
  options: { allowInsecureHttp?: boolean } = {},
): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    throw new Error("xprem updates URL must be a non-empty string.")
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid xprem updates URL: "${rawUrl}".`)
  }

  if (parsed.protocol !== "https:" && !(options.allowInsecureHttp && parsed.protocol === "http:")) {
    throw new Error(
      `xprem updates URL must use https:// (got "${parsed.protocol}"). Pass allowInsecureHttp: true only for local testing.`,
    )
  }

  if (isDisallowedHostedExpoDomain(parsed.hostname)) {
    throw new Error(
      `Hosted expo.dev URLs are disallowed ("${parsed.hostname}"). Point updates.url at your self-hosted xprem server.`,
    )
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "")
  const manifestPath = cleanPath.endsWith("/manifest") ? cleanPath : `${cleanPath}/manifest`
  parsed.pathname = manifestPath
  parsed.search = ""
  parsed.hash = ""

  return parsed.toString()
}

export function createXpremUpdatesConfig(
  options: XpremUpdatesConfigOptions,
): XpremExpoUpdatesConfig {
  const enabled = options.enabled ?? true
  if (!enabled) {
    return { enabled: false }
  }

  const appId = options.appId.trim()
  if (!appId) {
    throw new Error("xprem appId must be a non-empty string.")
  }

  const channel = options.channel.trim()
  if (!channel) {
    throw new Error("xprem channel must be a non-empty string.")
  }

  const url = normalizeXpremManifestUrl(options.url, {
    allowInsecureHttp: options.allowInsecureHttp,
  })

  const requestHeaders: Record<string, string> = {
    ...options.extraHeaders,
    "expo-channel-name": channel,
    "expo-app-id": appId,
  }

  if (options.branchSurfing === true) {
    requestHeaders["xprem-branch"] = ""
  } else if (typeof options.branchSurfing === "string") {
    requestHeaders["xprem-branch"] = options.branchSurfing
  }

  const config: XpremExpoUpdatesConfig = {
    enabled: true,
    url,
    fallbackToCacheTimeout: options.fallbackToCacheTimeout ?? 0,
    checkAutomatically: options.checkAutomatically ?? "ON_LOAD",
    requestHeaders,
  }

  if (!options.disableCodeSigning) {
    const certificate = options.codeSigningCertificate.trim()
    if (!certificate) {
      throw new Error(
        "codeSigningCertificate must be a non-empty path unless disableCodeSigning is true.",
      )
    }
    config.codeSigningCertificate = certificate
    config.codeSigningMetadata = {
      keyid: options.keyid?.trim() || XPREM_DEFAULT_CODE_SIGNING_KEY_ID,
      alg: options.alg?.trim() || XPREM_DEFAULT_CODE_SIGNING_ALG,
    }
  }

  return config
}

export function withXpremUpdates<TConfig extends ExpoConfigLike>(
  config: TConfig,
  options: WithXpremUpdatesOptions,
): Omit<TConfig, "updates" | "runtimeVersion"> & {
  updates: XpremExpoUpdatesConfig
  runtimeVersion: string | { policy: string }
} {
  const updates = createXpremUpdatesConfig(options)
  const runtimeVersion = options.runtimeVersion ?? {
    policy: XPREM_DEFAULT_RUNTIME_VERSION_POLICY,
  }

  return {
    ...config,
    runtimeVersion,
    updates,
  }
}
