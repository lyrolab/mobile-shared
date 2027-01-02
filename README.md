# @lyrolab/mobile-shared

Product-agnostic CLI, Expo SDK config helpers, `expo-updates` runtime helpers, a lint preset, a development device command, Fastlane lane templates, and reusable GitHub Actions workflows for self-hosted mobile delivery.

## Architecture

`@lyrolab/mobile-shared` is built around an **open-source, `expo.dev`-free** delivery pipeline targeting **Expo SDK 58+ / React Native 0.88+** and **`pnpm`**:

- **Open-source Expo SDK** (`expo`, `expo prebuild`, `expo-updates`, `@expo/fingerprint`) — no EAS cloud dependency.
- **Self-hosted OTA (`xprem` + pinned `eoas@3.2.8`)** — signed manifests (`rsa-v1_5-sha256`), fingerprint runtime versions, asset deduplication, progressive rollouts, rollbacks, and optional Sentry Hermes sourcemap uploads.
- **Local Native Releases (`expo prebuild` + Fastlane)** — `match` for iOS signing, local Android keystore via environment variables, store API build-number auto-increment, `gym` / Gradle builds, SHA-256 artifact manifests, strict cross-channel and integrity guards, and direct zero-queue uploads (`pilot` / `xcrun altool` for iOS, `supply` for Android).
- **Reusable GitHub Actions Workflows** — runner-agnostic `workflow_call` templates for CI OTA publish and rollback.

## Installation

```bash
pnpm add @lyrolab/mobile-shared
```

Optional peer dependencies (installed in mobile app workspaces):

- `expo >= 58.0.0`
- `expo-updates >= 58.0.0`
- `react >= 19.0.0`
- `react-native >= 0.88.0`

## Package Exports

| Subpath                           | Purpose                                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@lyrolab/mobile-shared`          | Barrel re-exporting config, runtime, and Fastlane path helpers                                                                                   |
| `@lyrolab/mobile-shared/config`   | `createXpremUpdatesConfig`, `withXpremUpdates`, `normalizeXpremManifestUrl`                                                                      |
| `@lyrolab/mobile-shared/runtime`  | `createForegroundUpdateController` for non-blocking foreground-boundary reloads                                                                  |
| `@lyrolab/mobile-shared/cli`      | Programmatic CLI functions (`runOtaPublish`, `runOtaRollback`, `runReleaseBuild`, `runReleaseSubmit`, `runRelease`, `defineMobileReleaseConfig`) |
| `@lyrolab/mobile-shared/fastlane` | `getFastlaneHelpersPath`, `getFastlaneTemplatesDir`, `getFastlaneRootDir`                                                                        |
| `@lyrolab/mobile-shared/lint`     | `lyrolabMobileOxlint`, `lyrolabMobileEslint`, `lyrolabMobilePlugin`                                                                              |
| `@lyrolab/mobile-shared/store`    | Store screenshots: sizes and checks, capture on simulators and emulators, PNG and HTML rendering                                                 |

---

## 1. Shared Expo Config Helper (`@lyrolab/mobile-shared/config`)

Configure `updates` and `runtimeVersion: { policy: "fingerprint" }` for a self-hosted `xprem` server in `app.config.ts`:

```ts
import type { ConfigContext, ExpoConfig } from "expo/config"
import { withXpremUpdates } from "@lyrolab/mobile-shared/config"

export default ({ config }: ConfigContext): ExpoConfig => {
  const baseConfig: ExpoConfig = {
    ...config,
    name: "Example App",
    slug: "example-app",
    version: "1.0.0",
    ios: { bundleIdentifier: "com.example.app" },
    android: { package: "com.example.app" },
  }

  return withXpremUpdates(baseConfig, {
    enabled: process.env.APP_VARIANT !== "development",
    url: "https://ota.example.com",
    appId: "00000000-0000-0000-0000-000000000000",
    channel: process.env.OTA_CHANNEL ?? "production",
    codeSigningCertificate: "./certs/xprem-public.pem",
  })
}
```

What `withXpremUpdates` configures:

- `updates.url`: normalized `https://.../manifest` URL (rejects hosted `expo.dev` domains).
- `updates.codeSigningCertificate` and `updates.codeSigningMetadata`: `{ keyid: "main", alg: "rsa-v1_5-sha256" }`.
- `updates.requestHeaders`: `{ "expo-channel-name": channel, "expo-app-id": appId }` (plus optional `"xprem-branch"` when `branchSurfing` is enabled).
- `updates.fallbackToCacheTimeout`: `0` (non-blocking startup).
- `updates.checkAutomatically`: `"ON_LOAD"` (configurable).
- `runtimeVersion`: `{ policy: "fingerprint" }`.

---

## 2. Foreground-Boundary OTA Runtime Helper (`@lyrolab/mobile-shared/runtime`)

Ensures OTA updates **never block app launch** and **never interrupt an active session**:

1. Starts immediately without awaiting network I/O.
2. Checks and downloads updates (or rollback-to-embedded directives) in the background.
3. Reloads **at most once** on the next `background -> active` `AppState` transition.

```ts
import * as Updates from "expo-updates"
import { AppState } from "react-native"
import { createForegroundUpdateController } from "@lyrolab/mobile-shared/runtime"

export const updateController = createForegroundUpdateController({
  updates: Updates,
  appState: AppState,
  minCheckIntervalMs: 60_000,
  onError(error, phase) {
    console.warn(`OTA ${phase} failed`, error)
  },
})

// Call once at app startup (non-blocking)
updateController.start()
```

---

## 3. CLI (`mobile-shared`)

### `mobile-shared ota publish`

Wraps pinned `eoas@3.2.8` with pre-flight guards, metadata extraction, optional Sentry sourcemap upload, and `GITHUB_STEP_SUMMARY` reporting.

```bash
XPREM_TOKEN=... mobile-shared ota publish \
  --branch production \
  --channel production \
  --env APP_VARIANT=production \
  --sentry
```

| Flag                             | Description                                                   | Default       |
| -------------------------------- | ------------------------------------------------------------- | ------------- |
| `--branch <name>`                | Required xprem branch name                                    | —             |
| `--channel <name>`               | Optional xprem channel name                                   | —             |
| `--platform <all\|ios\|android>` | Target platform                                               | `all`         |
| `--rollout-percentage <1-99>`    | Progressive rollout percentage                                | —             |
| `--server-url <url>`             | Override `updates.url` from Expo config                       | —             |
| `--output-dir <dir>`             | Export output directory                                       | `dist`        |
| `--message <text>`               | Update message override                                       | latest commit |
| `--upload-rate <number>`         | Max asset uploads/sec                                         | `10`          |
| `--package-runner <cmd>`         | Runner passed to `eoas` for Expo CLI                          | `pnpm exec`   |
| `--env <KEY=VALUE>`              | Extra env var injected for Expo config (repeatable)           | —             |
| `--sentry`                       | Run `sentry-expo-upload-sourcemaps <outputDir>` after publish | `false`       |
| `--allow-dirty`                  | Allow dirty git working tree (local debugging only)           | `false`       |
| `--dry-run`                      | Print commands without executing                              | `false`       |
| `--cwd <dir>`                    | Working directory                                             | `.`           |

Required environment variables:

- `XPREM_TOKEN` or `EOO_TOKEN` — xprem control-plane CLI token (`XPREM_TOKEN` is mapped to `EOO_TOKEN` for `eoas@3.2.8`).
- `SENTRY_AUTH_TOKEN` — required when `--sentry` is passed (plus `SENTRY_ORG` / `SENTRY_PROJECT` / `SENTRY_URL` or `@sentry/react-native/expo` plugin config).

### `mobile-shared ota rollback`

Wraps pinned `eoas@3.2.8 rollback --nonInteractive`.

```bash
XPREM_TOKEN=... mobile-shared ota rollback --branch production --platform all
```

| Flag                             | Description                             | Default |
| -------------------------------- | --------------------------------------- | ------- |
| `--branch <name>`                | Required xprem branch name              | —       |
| `--platform <all\|ios\|android>` | Target platform                         | `all`   |
| `--server-url <url>`             | Override `updates.url` from Expo config | —       |
| `--env <KEY=VALUE>`              | Extra env var (repeatable)              | —       |
| `--dry-run`                      | Print commands without executing        | `false` |
| `--cwd <dir>`                    | Working directory                       | `.`     |

### `mobile-shared release build`, `release submit`, and `release`

Local, `expo.dev`-free native release pipeline driving `expo prebuild` + Fastlane:

```bash
# 1. Build signed artifacts locally and record exact SHA-256 in release-manifest.json
mobile-shared release build --channel production --platform all

# 2. Verify the exact artifacts (QA / smoke test / device install)

# 3. Upload the exact verified artifacts (never rebuilds; blocks cross-channel promotion)
mobile-shared release submit --channel production --platform all

# Or combined with an inline verification hook:
mobile-shared release \
  --channel preview \
  --platform ios \
  --verify-command "pnpm run verify:ios"
```

#### Built-in Release Safety Guards

1. **Clean git working tree**: `release build` fails if uncommitted changes exist (unless `--allow-dirty`).
2. **Monotonic store build numbers**: queries App Store Connect (`latest_testflight_build_number`) / Google Play (`google_play_track_version_codes`) and auto-increments `+1`; refuses non-monotonic `--build-number` values.
3. **No cross-channel promotion**: `release submit` refuses to upload a manifest built for channel `A` (e.g. `preview`) to channel `B` (e.g. `production`).
4. **No rebuild between verification and upload**: `release submit` never runs `expo prebuild` or Fastlane build lanes, and re-computes each artifact's **SHA-256** right before upload, failing immediately if the binary changed or disappeared.

#### Consumer Config (`mobile-release.config.json`)

```json
{
  "appName": "ExampleApp",
  "outputDir": "build/releases",
  "ios": {
    "matchGitUrl": "git@github.com:example-org/certificates.git",
    "teamId": "ABCDE12345"
  },
  "android": {
    "projectDir": "android",
    "keystorePathEnv": "ANDROID_KEYSTORE_PATH",
    "keystorePasswordEnv": "ANDROID_KEYSTORE_PASSWORD",
    "keyAliasEnv": "ANDROID_KEY_ALIAS",
    "keyPasswordEnv": "ANDROID_KEY_PASSWORD",
    "serviceAccountJsonPathEnv": "GOOGLE_PLAY_JSON_KEY_PATH"
  },
  "channels": {
    "preview": {
      "env": {
        "APP_VARIANT": "preview",
        "OTA_CHANNEL": "preview"
      },
      "ios": {
        "bundleIdentifier": "com.example.app.preview",
        "scheme": "ExampleAppPreview",
        "workspace": "ios/ExampleAppPreview.xcworkspace",
        "matchType": "appstore",
        "exportMethod": "app-store",
        "uploader": "pilot",
        "testflightGroups": ["Internal Testers"]
      },
      "android": {
        "applicationId": "com.example.app.preview",
        "gradleTask": "bundleRelease",
        "track": "internal"
      }
    },
    "production": {
      "env": {
        "APP_VARIANT": "production",
        "OTA_CHANNEL": "production"
      },
      "ios": {
        "bundleIdentifier": "com.example.app",
        "scheme": "ExampleApp",
        "workspace": "ios/ExampleApp.xcworkspace",
        "matchType": "appstore",
        "exportMethod": "app-store",
        "uploader": "altool"
      },
      "android": {
        "applicationId": "com.example.app",
        "gradleTask": "bundleRelease",
        "track": "production"
      }
    }
  }
}
```

#### Minimal Consumer Fastlane Setup

Copy `fastlane/templates/Fastfile` and `fastlane/templates/Gemfile` from this package (or run `mobile-shared fastlane path` to locate `mobile_shared.rb`):

```ruby
# fastlane/Fastfile
helper_path = ENV.fetch(
  "MOBILE_SHARED_FASTLANE_HELPER",
  File.expand_path("../node_modules/@lyrolab/mobile-shared/fastlane/lib/mobile_shared.rb", __dir__)
)
require helper_path
MobileShared.register_lanes!(self)
```

### `mobile-shared dev-device`

Installs the development client of the app on **one** leased device, starts Metro, tunnels it to the device and opens the app. Devices come from a [Simlock](https://incubator.callstack.com/simlock/) service and are driven with `agent-device`; both CLIs must be on the `PATH`.

```bash
# iOS simulator (the default platform)
mobile-shared dev-device

# Android emulator, on a given model
mobile-shared dev-device --platform android --device "Pixel 9" --os 36

# A client built elsewhere (.app, .tar.gz or .apk; path or URL)
mobile-shared dev-device --artifact ./build/client.tar.gz

# Free the devices a killed run left behind
mobile-shared dev-device --release
```

| Variable        | Purpose                                                             |
| --------------- | ------------------------------------------------------------------- |
| `SIMLOCK_URL`   | Address of the lease service                                        |
| `SIMLOCK_TOKEN` | Its agent token (`AGENT_DEVICE_DAEMON_AUTH_TOKEN` is also accepted) |

What a run does:

1. **Checks the lease service.** It refuses, before any build, when the service is not running or is saturated: every device in use, requests already waiting, RAM budget exceeded, or new devices paused under memory pressure. The check runs again right before the lease request. A checkout that already holds its device passes.
2. **Gets the client.** The Expo fingerprint names it (`ios-<hash>.tar.gz` or `android-<hash>.apk`): it comes from the local cache, else from `artifactsUrl`, else from the configured build workflow.
3. **Starts Metro** on a free port.
4. **Requests one lease and waits for it.** The request is made once. The command sets no deadline on it and never retries it; the lease service answers with a device or an error.
5. **Opens the tunnels and the app**, then stays in the foreground.

The device is leased for the duration of the run. While it lasts, drive the app with `agent-device --session <session>`. Every end of the run (Ctrl-C, `SIGTERM`, a closed terminal, Metro exiting, a failure) stops Metro and the tunnels and releases the device; a failure also prints its error and exits with code 1. A second Ctrl-C does not interrupt the release, whose two steps are limited to 100 seconds each. When the release fails, the command exits with code 1 and prints the `--release` command to run. `--release` also frees a device whose run was killed.

#### Consumer Config (`dev-device.config.json`)

The file lives in the app directory. Only `slug` and `appId` are required.

```json
{
  "slug": "example-app",
  "appId": { "ios": "com.example.app.dev", "android": "com.example.app.dev" },
  "env": { "APP_VARIANT": "development" },
  "artifactsUrl": "dev-clients",
  "build": {
    "workflow": "dev-client.yaml",
    "sourcePaths": ["apps/mobile", "pnpm-lock.yaml"],
    "defaultBranch": "main",
    "pushCommand": ["git", "push"]
  },
  "backend": {
    "runtimeFile": ".dev/runtime.json",
    "portPath": "services.api.port",
    "originPath": "services.web.origin",
    "env": { "EXPO_PUBLIC_API_URL": "http://localhost:{apiPort}" },
    "sharedPorts": [4100]
  }
}
```

| Field                 | Purpose                                                                                                                                                                                                                                                                      |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `slug`                | `slug` of the Expo config. Names the sessions, the cache and the `exp+<slug>` scheme of the client                                                                                                                                                                           |
| `appId`               | Identifier of the development client: one string, or one per platform                                                                                                                                                                                                        |
| `env`                 | Environment of `expo-updates fingerprint:generate` and `expo start`                                                                                                                                                                                                          |
| `artifactsUrl`        | Where clients are served: a URL, or a path on the lease service (default `dev-clients`)                                                                                                                                                                                      |
| `build`               | GitHub Actions workflow that builds and serves a missing client. It takes the inputs `platform` and `fingerprint`. The command pushes the current branch for it, and refuses the default branch and uncommitted `sourcePaths`. Without `build`, a missing client is an error |
| `build.pushCommand`   | Command that receives `origin HEAD:<branch>`                                                                                                                                                                                                                                 |
| `backend`             | Local backend of the checkout. It is used while `runtimeFile` exists; otherwise the app keeps its default backend                                                                                                                                                            |
| `backend.portPath`    | Dot path of the backend port in `runtimeFile`                                                                                                                                                                                                                                |
| `backend.originPath`  | Dot path of the public origin. When present, requests reach the backend with its `Host`                                                                                                                                                                                      |
| `backend.env`         | Extra environment for Metro. `{apiPort}` is the port the device calls                                                                                                                                                                                                        |
| `backend.sharedPorts` | Fixed ports of services several checkouts share. iOS simulators on one host share its network, so a port another lease already tunnels is used as is and taken over when it frees up                                                                                         |

`runtimeFile`, `sourcePaths` and `pushCommand` are relative to the repository root.

---

## 4. Reusable GitHub Actions Workflows

Both reusable workflows work out of the box on **GitHub Free private repositories** (no mandatory GitHub Environment is declared inside either reusable workflow; callers on plans that support Environments can optionally attach `environment:` on their caller job).

### 4.1 Native Store Release (`reusable-mobile-release.yaml`)

Build, sign, and upload iOS and Android store builds directly from GitHub Actions runners — Android on Linux and iOS on any hosted or self-hosted macOS runner (`macos-latest`, `macos-26`, Blacksmith macOS, or `'["self-hosted", "mac-mini-build"]'`). Temporary keystores, `.p8` keys, SSH deploy keys, and macOS keychains are always wiped in `if: always()` steps.

```yaml
name: Mobile Release

on:
  workflow_dispatch:
    inputs:
      profile:
        type: choice
        options: [preview, production]
        default: preview
      platform:
        type: choice
        options: [all, ios, android]
        default: all
      submit:
        type: boolean
        default: true

jobs:
  release:
    uses: lyrolab/mobile-shared/.github/workflows/reusable-mobile-release.yaml@v1
    with:
      working-directory: packages/mobile
      profile: ${{ inputs.profile }}
      platform: ${{ inputs.platform }}
      android-runner: ubuntu-latest
      # Swap freely between hosted macOS or a self-hosted Mac runner JSON label array:
      ios-runner: '["self-hosted", "mac-mini-build"]'
      env-var-name: APP_VARIANT
      env-var-value: ${{ inputs.profile }}
      submit: ${{ inputs.submit }}
    secrets:
      # iOS (only required when platform is all or ios)
      match-git-url: ${{ secrets.MATCH_GIT_URL }}
      match-deploy-key: ${{ secrets.MATCH_DEPLOY_KEY }}
      match-password: ${{ secrets.MATCH_PASSWORD }}
      asc-key-id: ${{ secrets.ASC_KEY_ID }}
      asc-issuer-id: ${{ secrets.ASC_ISSUER_ID }}
      asc-key-content: ${{ secrets.ASC_KEY_CONTENT }}
      # Android (only required when platform is all or android)
      android-keystore-base64: ${{ secrets.ANDROID_KEYSTORE_BASE64 }}
      android-keystore-password: ${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
      android-key-alias: ${{ secrets.ANDROID_KEY_ALIAS }}
      android-key-password: ${{ secrets.ANDROID_KEY_PASSWORD }}
      play-service-account-json: ${{ secrets.PLAY_SERVICE_ACCOUNT_JSON }}
      # Optional
      sentry-auth-token: ${{ secrets.SENTRY_AUTH_TOKEN }}
```

> **Local Mac parity:** The exact same `mobile-shared release --profile preview --platform ios` command runs locally on a Mac when you export `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_PATH` (or `ASC_KEY_CONTENT`), `MATCH_GIT_URL`, and `MATCH_PASSWORD` (and the Android keystore / Play JSON paths for Android).

#### Release Workflow Inputs

| Input                   | Type      | Required | Default         | Description                                                                          |
| ----------------------- | --------- | -------- | --------------- | ------------------------------------------------------------------------------------ |
| `working-directory`     | `string`  | No       | `.`             | Expo app directory relative to repo root                                             |
| `profile`               | `string`  | Yes      | —               | Release profile/channel (`preview` or `production`)                                  |
| `platform`              | `string`  | No       | `all`           | `all`, `ios`, or `android`                                                           |
| `ref`                   | `string`  | No       | `""`            | Optional git ref to check out                                                        |
| `android-runner`        | `string`  | No       | `ubuntu-latest` | Linux runner label or JSON array string                                              |
| `ios-runner`            | `string`  | No       | `macos-latest`  | macOS runner label or JSON array string (e.g. `'["self-hosted", "mac-mini-build"]'`) |
| `node-version`          | `string`  | No       | `""`            | Node.js version override (defaults to `.nvmrc`, else `22`)                           |
| `pnpm-version`          | `string`  | No       | `""`            | pnpm version override (empty reads `packageManager` from `package.json`)             |
| `env-var-name`          | `string`  | No       | `""`            | Optional build variant env var name (e.g. `APP_VARIANT`)                             |
| `env-var-value`         | `string`  | No       | `""`            | Value for `env-var-name`                                                             |
| `extra-env`             | `string`  | No       | `""`            | Optional newline-separated `KEY=VALUE` env vars injected for Expo config             |
| `submit`                | `boolean` | No       | `true`          | Upload verified artifacts to App Store Connect / Google Play (`false` = build only)  |
| `config-path`           | `string`  | No       | `""`            | Optional path to `mobile-release.config.json`                                        |
| `android-track`         | `string`  | No       | `""`            | Optional Google Play track override                                                  |
| `ios-uploader`          | `string`  | No       | `""`            | Optional iOS uploader override (`pilot` or `altool`)                                 |
| `java-version`          | `string`  | No       | `17`            | JDK version for Android Gradle builds                                                |
| `ruby-version`          | `string`  | No       | `3.3`           | Ruby version for Fastlane                                                            |
| `mobile-shared-version` | `string`  | No       | `latest`        | Fallback `@lyrolab/mobile-shared` version if not installed in consumer               |

#### Release Workflow Secrets

All secrets are optional at the workflow signature level so single-platform callers only pass what they need; each platform job validates its required secrets upfront.

| Secret                          | Platform | Description                                                    |
| ------------------------------- | -------- | -------------------------------------------------------------- |
| `match-git-url`                 | iOS      | Fastlane `match` git repo URL (optional if set in config)      |
| `match-git-basic-authorization` | iOS      | Base64 HTTP Basic auth (`user:token`) for HTTPS `match` access |
| `match-deploy-key`              | iOS      | SSH private deploy key for SSH `match` access                  |
| `match-password`                | iOS      | Passphrase to decrypt `match` certificates/profiles            |
| `asc-key-id`                    | iOS      | App Store Connect API Key ID                                   |
| `asc-issuer-id`                 | iOS      | App Store Connect API Issuer ID                                |
| `asc-key-content`               | iOS      | App Store Connect `.p8` private key (base64 or raw PEM)        |
| `android-keystore-base64`       | Android  | Base64-encoded release keystore (`.jks` / `.keystore`)         |
| `android-keystore-password`     | Android  | Android keystore password                                      |
| `android-key-alias`             | Android  | Android signing key alias                                      |
| `android-key-password`          | Android  | Android signing key password                                   |
| `play-service-account-json`     | Android  | Google Play service account JSON (raw or base64-encoded)       |
| `sentry-auth-token`             | Optional | Sentry auth token for symbol uploads during native build       |

---

### 4.2 OTA Publish & Rollback (`reusable-mobile-ota.yaml`)

Reference `.github/workflows/reusable-mobile-ota.yaml` from any consumer repository:

```yaml
name: Mobile OTA

on:
  workflow_dispatch:
    inputs:
      action:
        type: choice
        options: [publish, rollback]
        default: publish
      branch:
        type: string
        default: preview
      rollout_percentage:
        type: string
        default: ""

jobs:
  ota:
    uses: lyrolab/mobile-shared/.github/workflows/reusable-mobile-ota.yaml@v1
    with:
      working-directory: packages/mobile
      channel: ${{ inputs.branch }}
      branch: ${{ inputs.branch }}
      rollout-percentage: ${{ inputs.rollout_percentage }}
      env-var-name: APP_VARIANT
      env-var-value: ${{ inputs.branch }}
      runner: ubuntu-latest
      sentry-enabled: true
      action: ${{ inputs.action }}
    secrets:
      xprem-token: ${{ secrets.XPREM_TOKEN }}
      sentry-auth-token: ${{ secrets.SENTRY_AUTH_TOKEN }}
```

#### OTA Workflow Inputs

| Input                   | Type      | Required | Default         | Description                                                              |
| ----------------------- | --------- | -------- | --------------- | ------------------------------------------------------------------------ |
| `working-directory`     | `string`  | No       | `.`             | Expo app directory relative to repo root                                 |
| `channel`               | `string`  | No       | `""`            | Optional xprem channel name (`--channel`)                                |
| `branch`                | `string`  | Yes      | —               | Target xprem OTA branch                                                  |
| `rollout-percentage`    | `string`  | No       | `""`            | Progressive rollout percentage (`1`–`99`)                                |
| `env-var-name`          | `string`  | No       | `""`            | Env var name injected for Expo config (e.g. `APP_VARIANT`)               |
| `env-var-value`         | `string`  | No       | `""`            | Env var value when `env-var-name` is set                                 |
| `extra-env`             | `string`  | No       | `""`            | Optional newline-separated `KEY=VALUE` env vars injected for Expo config |
| `runner`                | `string`  | No       | `ubuntu-latest` | Runner label or JSON array string                                        |
| `ref`                   | `string`  | No       | `""`            | Optional git ref to check out                                            |
| `sentry-enabled`        | `boolean` | No       | `false`         | Upload Hermes sourcemaps to Sentry after publish                         |
| `action`                | `string`  | No       | `publish`       | `publish` or `rollback`                                                  |
| `platform`              | `string`  | No       | `all`           | `all`, `ios`, or `android`                                               |
| `message`               | `string`  | No       | `""`            | Optional update message override                                         |
| `output-dir`            | `string`  | No       | `dist`          | Export output directory                                                  |
| `server-url`            | `string`  | No       | `""`            | Optional xprem server URL override                                       |
| `node-version`          | `string`  | No       | `""`            | Node.js version override (defaults to `.nvmrc`, else `22`)               |
| `pnpm-version`          | `string`  | No       | `""`            | pnpm version override (empty reads `packageManager` from `package.json`) |
| `mobile-shared-version` | `string`  | No       | `latest`        | Fallback `@lyrolab/mobile-shared` version if not installed in consumer   |
| `sentry-org`            | `string`  | No       | `""`            | Optional `SENTRY_ORG` override                                           |
| `sentry-project`        | `string`  | No       | `""`            | Optional `SENTRY_PROJECT` override                                       |
| `sentry-url`            | `string`  | No       | `""`            | Optional `SENTRY_URL` override                                           |

#### OTA Workflow Secrets

| Secret              | Required | Description                                                           |
| ------------------- | -------- | --------------------------------------------------------------------- |
| `xprem-token`       | Yes      | xprem control-plane CLI token (passed to `eoas@3.2.8` as `EOO_TOKEN`) |
| `sentry-auth-token` | No       | Sentry auth token (required when `sentry-enabled: true`)              |

---

## 5. Lint Preset (`@lyrolab/mobile-shared/lint`)

One plugin, `lyrolab-mobile`, that loads in Oxlint and ESLint.

```ts
// oxlint.config.mts
import { lyrolabMobileOxlint } from "@lyrolab/mobile-shared/lint"
import { defineConfig } from "oxlint"

export default defineConfig({ extends: [lyrolabMobileOxlint] })
```

```js
// eslint.config.mjs
import { lyrolabMobileEslint } from "@lyrolab/mobile-shared/lint"

export default [lyrolabMobileEslint]
```

`lyrolabMobilePlugin` is the `jsPlugins` entry alone, for a config that picks its own rules.

### `lyrolab-mobile/no-as-child-style-array`

Reports an array `style` on the single child of the `expo-router` components that clone it through their `Slot`:

- `<Link asChild>` and `<Link.Trigger>` from `expo-router`
- `<TabList asChild>` from `expo-router/ui`

That `Slot` throws on an array in development only, so tests and builds in production mode do not see it.

```tsx
// Reported
<Link href="/" asChild>
  <Pressable style={[styles.row, styles.active]} />
</Link>

// Accepted
<Link href="/" asChild>
  <Pressable style={StyleSheet.flatten([styles.row, styles.active])} />
</Link>
```

The rule follows import aliases and namespaces, and reads the child from the JSX children or an inline `children` prop. It sees an array where it is written, including in a condition or a fallback, and does not follow variables.

---

## 6. Store Screenshots (`@lyrolab/mobile-shared/store`)

Everything between an app that can show a screen from fixtures and the images both stores accept.

| Part                                                                                   | What it gives                                                                                                     |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `storeDisplays`, `checkStoreImage`, `checkStoreSet`                                    | The sizes, shapes and counts of App Store and Google Play screenshot sets, and what a store would refuse in yours |
| `checkPlayIcon`, `checkPlayFeatureGraphic`                                             | The same for the two Google Play graphics                                                                         |
| `withIosSimulator`                                                                     | A simulator in a device set of its own, with a clean status bar and the app installed, deleted at the end         |
| `withAndroidEmulator`                                                                  | The same with an emulator, which takes the shape of any phone, tablet or foldable                                 |
| `captureScenes`                                                                        | Opens each scene in each language, waits for the app, and saves the screen once it is still                       |
| `renderHtmlToPng`                                                                      | Draws a page with headless Chrome, to frame a capture with its caption                                            |
| `decodePng`, `encodeOpaquePng`, `encodeRgbaPng`, `resizeImage`, `padImage`, `fitImage` | PNG files without an image package                                                                                |

### The app's side

The app is told which scene to open and reports when it is ready:

```json
{ "status": "ready", "scene": "inbox", "locale": "en", "problems": [] }
```

`status` is `opening`, `ready` or `failed`. Anything in `problems` (a request without a fixture, for example) fails the capture of that scene. Any other field is kept: the report is saved beside the image.

On iOS, nothing outside the app can tell that a system prompt covers it. Ask for no permission in a capture, and report a problem when `AppState` leaves `active` once the scene is ready.

- **iOS:** read the scene with `Settings.get(sceneArgument)` from `react-native`, and write the report to `reportFile` in the Documents folder.
- **Android:** read the scene from the deep link, and log the report on one line after `reportPrefix`.

### Capture

```ts
import { createSpawnCommandRunner } from "@lyrolab/mobile-shared/cli"
import { captureScenes, withIosSimulator } from "@lyrolab/mobile-shared/store"

const deps = { runner: createSpawnCommandRunner() }
const failures = await withIosSimulator(
  {
    appPath: "build/App.app",
    bundleId: "com.example.app.dev",
    model: "iPhone 17 Pro Max",
    deviceSet: `${process.env.HOME}/.cache/my-app-captures/devices`,
    sceneArgument: "storeScene",
    reportFile: "store-capture.json",
  },
  deps,
  (device) =>
    captureScenes(
      device,
      {
        scenes: [{ name: "inbox" }, { name: "chat", appearance: "dark" }],
        locales: [
          { name: "en", tag: "en-US" },
          { name: "fr", tag: "fr-FR" },
        ],
        outputDirectory: "captures/iphone-6.9",
      },
      deps,
    ),
)
```

Each scene is tried once. `captureScenes` returns the scenes that failed and why, and leaves no image for them, not even an earlier one. When the app reports nothing at all, every scene left fails too, without being tried.

On a shared machine, a capture stays out of the way of everyone else: one capture at a time holds a device set or a port, an occupied port is refused, and everything it started is stopped and deleted at the end, also after an error, a SIGINT or a SIGTERM.

A foldable iPhone starts folded, with its inner display off. For that display, pass `display` and `foldHelperSource`, the `apple/fold-helper/Fold.m` of the npm package `agent-device`.

## Local Development

```bash
pnpm install
pnpm run format:check
pnpm run lint
pnpm run typecheck
pnpm run build
pnpm test
```
