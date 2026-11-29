export {
  XPREM_DEFAULT_CODE_SIGNING_ALG,
  XPREM_DEFAULT_CODE_SIGNING_KEY_ID,
  XPREM_DEFAULT_RUNTIME_VERSION_POLICY,
  createXpremUpdatesConfig,
  normalizeXpremManifestUrl,
  withXpremUpdates,
} from "./xprem.js"
export type {
  ExpoConfigLike,
  ExpoUpdatesCheckAutomatically,
  WithXpremUpdatesOptions,
  XpremCodeSigningMetadata,
  XpremExpoUpdatesConfig,
  XpremUpdatesConfigOptions,
} from "./xprem.js"
