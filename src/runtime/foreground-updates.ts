export type AppStateStatus = "active" | "background" | "inactive" | "unknown" | "extension"

export interface AppStateSubscription {
  remove(): void
}

export interface AppStateAdapter {
  currentState: AppStateStatus
  addEventListener(
    type: "change",
    listener: (nextState: AppStateStatus) => void,
  ): AppStateSubscription
}

export interface UpdateCheckResultLike {
  isAvailable: boolean
  isRollBackToEmbedded?: boolean
}

export interface UpdateFetchResultLike {
  isNew: boolean
  isRollBackToEmbedded?: boolean
}

export interface UpdatesAdapter {
  isEnabled: boolean
  checkForUpdateAsync(): Promise<UpdateCheckResultLike>
  fetchUpdateAsync(): Promise<UpdateFetchResultLike>
  reloadAsync(options?: Record<string, unknown>): Promise<void>
}

export type ForegroundUpdateStatus =
  | "disabled"
  | "idle"
  | "checking"
  | "downloading"
  | "ready_to_reload"
  | "reloading"

export type ForegroundUpdatePhase = "check" | "fetch" | "reload"

export interface ForegroundUpdateSnapshot {
  status: ForegroundUpdateStatus
  pendingReload: boolean
  hasReloaded: boolean
  lastCheckedAt: number | null
  lastError: unknown
}

export interface ForegroundUpdateControllerOptions {
  /**
   * `expo-updates` module (or compatible mock in tests).
   */
  updates: UpdatesAdapter
  /**
   * React Native `AppState` module (or compatible mock in tests).
   */
  appState: AppStateAdapter
  /**
   * Automatically check for updates in the background when `start()` is called.
   * Non-blocking: never delays app startup. Defaults to `true`.
   */
  checkOnStart?: boolean
  /**
   * Automatically check for updates when returning to the foreground and no update is pending.
   * Defaults to `true`.
   */
  checkOnForeground?: boolean
  /**
   * Minimum interval in milliseconds between background update checks.
   * Defaults to 60_000 (1 minute).
   */
  minCheckIntervalMs?: number
  /**
   * Whether transitioning from `"inactive"` -> `"active"` (e.g. Control Center / system dialog)
   * should trigger a pending reload. Defaults to `false` so only full `"background"` -> `"active"`
   * transitions reload the app.
   */
  reloadFromInactive?: boolean
  /**
   * Optional options forwarded to `Updates.reloadAsync(options)`.
   */
  reloadOptions?: Record<string, unknown>
  /**
   * Clock source for deterministic testing. Defaults to `Date.now`.
   */
  now?: () => number
  /**
   * Called whenever a check, download, or reload fails. Errors never crash the app.
   */
  onError?: (error: unknown, phase: ForegroundUpdatePhase) => void
  /**
   * Called when an update or rollback has finished downloading and is queued for the next
   * background -> foreground transition.
   */
  onUpdateReady?: (info: { isRollBackToEmbedded: boolean }) => void
  /**
   * Called immediately before `Updates.reloadAsync()` is invoked.
   */
  onBeforeReload?: () => void
}

export interface ForegroundUpdateController {
  /**
   * Start listening for AppState transitions and optionally trigger a non-blocking initial check.
   */
  start(): void
  /**
   * Remove AppState listeners and stop handling transitions.
   */
  stop(): void
  /**
   * Trigger a background check & download immediately (deduplicated if already running).
   * Returns `true` if an update is downloaded and queued for reload.
   */
  checkNow(options?: { force?: boolean }): Promise<boolean>
  /**
   * Current controller state snapshot.
   */
  getState(): ForegroundUpdateSnapshot
  /**
   * Subscribe to state snapshot changes. Returns an unsubscribe function.
   */
  subscribe(listener: (snapshot: ForegroundUpdateSnapshot) => void): () => void
}

const DEFAULT_MIN_CHECK_INTERVAL_MS = 60_000

export function createForegroundUpdateController(
  options: ForegroundUpdateControllerOptions,
): ForegroundUpdateController {
  const {
    updates,
    appState,
    checkOnStart = true,
    checkOnForeground = true,
    minCheckIntervalMs = DEFAULT_MIN_CHECK_INTERVAL_MS,
    reloadFromInactive = false,
    reloadOptions,
    now = () => Date.now(),
    onError,
    onUpdateReady,
    onBeforeReload,
  } = options

  let started = false
  let subscription: AppStateSubscription | null = null
  let previousAppState: AppStateStatus = appState.currentState
  let inFlightCheck: Promise<boolean> | null = null
  let inFlightReload: Promise<void> | null = null

  let snapshot: ForegroundUpdateSnapshot = {
    status: updates.isEnabled ? "idle" : "disabled",
    pendingReload: false,
    hasReloaded: false,
    lastCheckedAt: null,
    lastError: null,
  }

  const listeners = new Set<(next: ForegroundUpdateSnapshot) => void>()

  function updateSnapshot(patch: Partial<ForegroundUpdateSnapshot>): void {
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) {
      listener(snapshot)
    }
  }

  async function runCheckAndDownload(force: boolean): Promise<boolean> {
    if (!updates.isEnabled) {
      return false
    }

    if (snapshot.pendingReload || snapshot.hasReloaded) {
      return snapshot.pendingReload
    }

    const currentTime = now()
    if (
      !force &&
      snapshot.lastCheckedAt !== null &&
      currentTime - snapshot.lastCheckedAt < minCheckIntervalMs
    ) {
      return false
    }

    if (inFlightCheck) {
      return inFlightCheck
    }

    const task = (async (): Promise<boolean> => {
      updateSnapshot({ status: "checking", lastError: null, lastCheckedAt: now() })

      let checkResult: UpdateCheckResultLike
      try {
        checkResult = await updates.checkForUpdateAsync()
      } catch (error) {
        updateSnapshot({ status: "idle", lastError: error })
        onError?.(error, "check")
        return false
      }

      const shouldFetch = Boolean(checkResult.isAvailable || checkResult.isRollBackToEmbedded)
      if (!shouldFetch) {
        updateSnapshot({ status: "idle" })
        return false
      }

      updateSnapshot({ status: "downloading" })

      let fetchResult: UpdateFetchResultLike
      try {
        fetchResult = await updates.fetchUpdateAsync()
      } catch (error) {
        updateSnapshot({ status: "idle", lastError: error })
        onError?.(error, "fetch")
        return false
      }

      const ready = Boolean(fetchResult.isNew || fetchResult.isRollBackToEmbedded)
      if (!ready) {
        updateSnapshot({ status: "idle" })
        return false
      }

      updateSnapshot({ status: "ready_to_reload", pendingReload: true })
      onUpdateReady?.({ isRollBackToEmbedded: Boolean(fetchResult.isRollBackToEmbedded) })
      return true
    })().finally(() => {
      inFlightCheck = null
    })

    inFlightCheck = task
    return task
  }

  async function triggerReloadOnce(): Promise<void> {
    if (!snapshot.pendingReload || snapshot.hasReloaded || inFlightReload) {
      return
    }

    updateSnapshot({ status: "reloading", pendingReload: false, hasReloaded: true })
    onBeforeReload?.()

    const task = (async () => {
      try {
        await updates.reloadAsync(reloadOptions)
      } catch (error) {
        updateSnapshot({
          status: "ready_to_reload",
          pendingReload: true,
          hasReloaded: false,
          lastError: error,
        })
        onError?.(error, "reload")
      }
    })().finally(() => {
      inFlightReload = null
    })

    inFlightReload = task
    await task
  }

  function isReloadBoundaryTransition(from: AppStateStatus, to: AppStateStatus): boolean {
    if (to !== "active") {
      return false
    }
    if (from === "background") {
      return true
    }
    return reloadFromInactive && from === "inactive"
  }

  function handleAppStateChange(nextState: AppStateStatus): void {
    const prev = previousAppState
    previousAppState = nextState

    if (!started || !updates.isEnabled) {
      return
    }

    if (isReloadBoundaryTransition(prev, nextState)) {
      if (snapshot.pendingReload && !snapshot.hasReloaded) {
        void triggerReloadOnce()
        return
      }
      if (checkOnForeground) {
        void runCheckAndDownload(false)
      }
    }
  }

  return {
    start(): void {
      if (started) {
        return
      }
      if (!updates.isEnabled) {
        updateSnapshot({ status: "disabled" })
        return
      }

      started = true
      previousAppState = appState.currentState
      subscription = appState.addEventListener("change", handleAppStateChange)

      if (checkOnStart) {
        // Intentionally not awaited: startup must never block on OTA network I/O.
        void runCheckAndDownload(false)
      }
    },

    stop(): void {
      if (!started) {
        return
      }
      started = false
      subscription?.remove()
      subscription = null
    },

    checkNow(checkOptions?: { force?: boolean }): Promise<boolean> {
      return runCheckAndDownload(checkOptions?.force ?? true)
    },

    getState(): ForegroundUpdateSnapshot {
      return snapshot
    },

    subscribe(listener: (next: ForegroundUpdateSnapshot) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
