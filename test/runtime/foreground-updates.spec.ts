import { describe, expect, it, vi } from "vitest"

import {
  createForegroundUpdateController,
  type AppStateAdapter,
  type AppStateStatus,
  type UpdatesAdapter,
} from "../../src/runtime/index.js"

function createMockAppState(initial: AppStateStatus = "active") {
  const listeners = new Set<(state: AppStateStatus) => void>()
  const adapter: AppStateAdapter = {
    currentState: initial,
    addEventListener(_type, listener) {
      listeners.add(listener)
      return {
        remove() {
          listeners.delete(listener)
        },
      }
    },
  }

  return {
    adapter,
    emit(next: AppStateStatus) {
      adapter.currentState = next
      for (const listener of listeners) {
        listener(next)
      }
    },
    listenerCount() {
      return listeners.size
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe("createForegroundUpdateController", () => {
  it("is a safe no-op when expo-updates is disabled", async () => {
    const appState = createMockAppState("active")
    const updates: UpdatesAdapter = {
      isEnabled: false,
      checkForUpdateAsync: vi.fn(),
      fetchUpdateAsync: vi.fn(),
      reloadAsync: vi.fn(),
    }

    const controller = createForegroundUpdateController({
      updates,
      appState: appState.adapter,
    })

    controller.start()
    expect(controller.getState().status).toBe("disabled")
    expect(appState.listenerCount()).toBe(0)
    expect(updates.checkForUpdateAsync).not.toHaveBeenCalled()
    expect(await controller.checkNow()).toBe(false)
  })

  it("downloads in background on start without reloading, then reloads once on background -> active", async () => {
    const appState = createMockAppState("active")
    const onUpdateReady = vi.fn()
    const onBeforeReload = vi.fn()

    const updates: UpdatesAdapter = {
      isEnabled: true,
      checkForUpdateAsync: vi.fn(async () => ({ isAvailable: true })),
      fetchUpdateAsync: vi.fn(async () => ({ isNew: true })),
      reloadAsync: vi.fn(async () => {}),
    }

    const controller = createForegroundUpdateController({
      updates,
      appState: appState.adapter,
      onUpdateReady,
      onBeforeReload,
    })

    // Non-blocking start
    controller.start()
    await flushMicrotasks()

    expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1)
    expect(updates.fetchUpdateAsync).toHaveBeenCalledTimes(1)
    expect(updates.reloadAsync).not.toHaveBeenCalled()
    expect(controller.getState().status).toBe("ready_to_reload")
    expect(controller.getState().pendingReload).toBe(true)
    expect(onUpdateReady).toHaveBeenCalledWith({ isRollBackToEmbedded: false })

    // Brief inactive -> active (e.g. Control Center) should NOT reload by default
    appState.emit("inactive")
    appState.emit("active")
    await flushMicrotasks()
    expect(updates.reloadAsync).not.toHaveBeenCalled()

    // Full background -> active triggers reload exactly once
    appState.emit("background")
    appState.emit("active")
    await flushMicrotasks()

    expect(onBeforeReload).toHaveBeenCalledTimes(1)
    expect(updates.reloadAsync).toHaveBeenCalledTimes(1)
    expect(controller.getState().hasReloaded).toBe(true)

    // Subsequent background -> active must NOT reload a second time
    appState.emit("background")
    appState.emit("active")
    await flushMicrotasks()

    expect(updates.reloadAsync).toHaveBeenCalledTimes(1)
  })

  it("handles rollback-to-embedded directives cleanly", async () => {
    const appState = createMockAppState("active")
    const onUpdateReady = vi.fn()

    const updates: UpdatesAdapter = {
      isEnabled: true,
      checkForUpdateAsync: vi.fn(async () => ({
        isAvailable: false,
        isRollBackToEmbedded: true,
      })),
      fetchUpdateAsync: vi.fn(async () => ({
        isNew: false,
        isRollBackToEmbedded: true,
      })),
      reloadAsync: vi.fn(async () => {}),
    }

    const controller = createForegroundUpdateController({
      updates,
      appState: appState.adapter,
      onUpdateReady,
    })

    controller.start()
    await flushMicrotasks()

    expect(controller.getState().pendingReload).toBe(true)
    expect(onUpdateReady).toHaveBeenCalledWith({ isRollBackToEmbedded: true })

    appState.emit("background")
    appState.emit("active")
    await flushMicrotasks()

    expect(updates.reloadAsync).toHaveBeenCalledTimes(1)
  })

  it("throttles foreground checks using minCheckIntervalMs and deduplicates concurrent checks", async () => {
    const appState = createMockAppState("active")
    let nowMs = 1_000

    let resolveCheck!: () => void
    const checkForUpdateAsync = vi.fn(
      () =>
        new Promise<{ isAvailable: boolean }>((resolve) => {
          resolveCheck = () => resolve({ isAvailable: false })
        }),
    )

    const updates: UpdatesAdapter = {
      isEnabled: true,
      checkForUpdateAsync,
      fetchUpdateAsync: vi.fn(async () => ({ isNew: false })),
      reloadAsync: vi.fn(async () => {}),
    }

    const controller = createForegroundUpdateController({
      updates,
      appState: appState.adapter,
      checkOnStart: false,
      minCheckIntervalMs: 60_000,
      now: () => nowMs,
    })

    controller.start()

    // Concurrent calls deduplicate
    const p1 = controller.checkNow({ force: true })
    const p2 = controller.checkNow({ force: true })
    resolveCheck()
    await Promise.all([p1, p2])
    expect(checkForUpdateAsync).toHaveBeenCalledTimes(1)

    // Foreground before minCheckIntervalMs elapses is skipped
    nowMs += 30_000
    appState.emit("background")
    appState.emit("active")
    await flushMicrotasks()
    expect(checkForUpdateAsync).toHaveBeenCalledTimes(1)

    // Foreground after minCheckIntervalMs triggers a new check
    nowMs += 35_000
    const nextCheck = vi.fn(async () => ({ isAvailable: false }))
    updates.checkForUpdateAsync = nextCheck
    appState.emit("background")
    appState.emit("active")
    await flushMicrotasks()
    expect(nextCheck).toHaveBeenCalledTimes(1)
  })

  it("reports errors without throwing and resets reload state if reloadAsync fails", async () => {
    const appState = createMockAppState("active")
    const onError = vi.fn()
    const reloadError = new Error("reload failed")

    const updates: UpdatesAdapter = {
      isEnabled: true,
      checkForUpdateAsync: vi.fn(async () => ({ isAvailable: true })),
      fetchUpdateAsync: vi.fn(async () => ({ isNew: true })),
      reloadAsync: vi.fn(async () => {
        throw reloadError
      }),
    }

    const controller = createForegroundUpdateController({
      updates,
      appState: appState.adapter,
      onError,
    })

    controller.start()
    await flushMicrotasks()

    appState.emit("background")
    appState.emit("active")
    await flushMicrotasks()

    expect(onError).toHaveBeenCalledWith(reloadError, "reload")
    expect(controller.getState().pendingReload).toBe(true)
    expect(controller.getState().hasReloaded).toBe(false)

    controller.stop()
    expect(appState.listenerCount()).toBe(0)
  })
})
