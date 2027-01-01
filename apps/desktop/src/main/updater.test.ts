import { describe, expect, test } from "bun:test";

import type { AppUpdateState } from "@postkit/media";

import {
  createAppUpdaterController,
  type UpdaterBackend,
  type UpdaterCheckResult,
  type UpdaterDownloadCallbacks,
} from "./updater.js";

function createMockUpdater(overrides?: {
  configured?: boolean;
  checkResult?: UpdaterCheckResult;
  downloadBehavior?: (callbacks: UpdaterDownloadCallbacks | undefined) => Promise<void>;
  quitAndInstallBehavior?: (() => void | Promise<void>) | null;
}) {
  let checkCalls = 0;
  let quitCalls = 0;
  let errorListener: ((error: Error) => void) | null = null;

  const backend: UpdaterBackend = {
    configured: overrides?.configured ?? true,
    currentVersion: "0.3.0",
    async checkForUpdate() {
      checkCalls++;
      return (
        overrides?.checkResult ?? {
          updateAvailable: true,
          version: "0.4.0",
        }
      );
    },
    async downloadUpdate(callbacks) {
      if (overrides?.downloadBehavior) {
        await overrides.downloadBehavior(callbacks);
        return;
      }
      callbacks?.onProgress?.({
        percent: 25,
        bytesDownloaded: 50,
        totalBytes: 200,
        message: "Downloading update...",
      });
      callbacks?.onProgress?.({
        percent: 100,
        bytesDownloaded: 200,
        totalBytes: 200,
        message: "Download complete. Preparing restart...",
      });
    },
    quitAndInstall() {
      quitCalls++;
      if (overrides?.quitAndInstallBehavior !== undefined) {
        return overrides.quitAndInstallBehavior === null
          ? undefined
          : overrides.quitAndInstallBehavior();
      }
    },
    onError(listener) {
      errorListener = listener;
    },
  };

  return {
    backend,
    emitError: (error: Error) => errorListener?.(error),
    stats: () => ({ checkCalls, quitCalls }),
  };
}

describe("createAppUpdaterController", () => {
  test("stays idle and skips network check when updates are not configured", async () => {
    const mock = createMockUpdater({ configured: false });
    const controller = createAppUpdaterController({
      updater: mock.backend,
      hasActiveJobs: () => false,
      onStateChange: () => {},
    });

    const state = await controller.checkForUpdate();
    expect(state.configured).toBe(false);
    expect(state.phase).toBe("idle");
    expect(mock.stats().checkCalls).toBe(0);
  });

  test("checks, streams download progress, and triggers quitAndInstall automatically", async () => {
    const states: AppUpdateState[] = [];
    const mock = createMockUpdater();
    const controller = createAppUpdaterController({
      updater: mock.backend,
      hasActiveJobs: () => false,
      onStateChange: (s) => states.push(s),
      applyTimeoutMs: 50,
    });

    const checked = await controller.checkForUpdate();
    expect(checked.phase).toBe("available");
    expect(checked.availableVersion).toBe("0.4.0");

    const started = await controller.downloadAndInstall();
    expect(started.phase).toBe("downloading");

    await new Promise((r) => setTimeout(r, 20));
    expect(mock.stats().quitCalls).toBe(1);
    expect(states.some((s) => s.phase === "downloading" && s.percent === 25)).toBe(true);
    expect(states.some((s) => s.phase === "installing" && s.percent === 100)).toBe(true);
    controller.dispose();
  });

  test("preserves detailed error when download fails", async () => {
    const states: AppUpdateState[] = [];
    const mock = createMockUpdater({
      downloadBehavior: async () => {
        throw new Error("TLS handshake timed out");
      },
    });

    const controller = createAppUpdaterController({
      updater: mock.backend,
      hasActiveJobs: () => false,
      onStateChange: (s) => states.push(s),
    });

    await controller.checkForUpdate();
    await controller.downloadAndInstall();
    await new Promise((r) => setTimeout(r, 20));

    expect(mock.stats().quitCalls).toBe(0);
    expect(controller.currentState().phase).toBe("error");
    expect(controller.currentState().error).toBe("TLS handshake timed out");
    controller.dispose();
  });

  test("recovers to error state if quitAndInstall fails to restart the process", async () => {
    const mock = createMockUpdater({ quitAndInstallBehavior: null });
    const controller = createAppUpdaterController({
      updater: mock.backend,
      hasActiveJobs: () => false,
      onStateChange: () => {},
      applyTimeoutMs: 25,
    });

    await controller.checkForUpdate();
    await controller.downloadAndInstall();
    await new Promise((r) => setTimeout(r, 60));

    expect(controller.currentState().phase).toBe("error");
    expect(controller.currentState().error).toContain("Could not restart automatically");
    controller.dispose();
  });

  test("refuses update while conversion jobs are active", async () => {
    const mock = createMockUpdater();
    const controller = createAppUpdaterController({
      updater: mock.backend,
      hasActiveJobs: () => true,
      onStateChange: () => {},
    });

    await controller.checkForUpdate();
    const res = await controller.downloadAndInstall();
    expect(res.phase).toBe("error");
    expect(res.error).toContain("active conversions");
    expect(mock.stats().quitCalls).toBe(0);
    controller.dispose();
  });

  test("surfaces quitAndInstall error event immediately without waiting for timeout", async () => {
    const mock = createMockUpdater({
      quitAndInstallBehavior: () => {
        mock.emitError(new Error("spawn EACCES"));
      },
    });
    const controller = createAppUpdaterController({
      updater: mock.backend,
      hasActiveJobs: () => false,
      onStateChange: () => {},
      applyTimeoutMs: 5000,
    });

    await controller.checkForUpdate();
    await controller.downloadAndInstall();
    await new Promise((r) => setTimeout(r, 20));

    expect(controller.currentState().phase).toBe("error");
    expect(controller.currentState().error).toBe("spawn EACCES");
    controller.dispose();
  });

  test("keeps downloading state when downloadAndInstall is called again while jobs are active", async () => {
    let active = false;
    const { promise: downloadGate, resolve: releaseDownload } = Promise.withResolvers<void>();
    const mock = createMockUpdater({
      downloadBehavior: async () => {
        await downloadGate;
      },
    });
    const controller = createAppUpdaterController({
      updater: mock.backend,
      hasActiveJobs: () => active,
      onStateChange: () => {},
    });

    await controller.checkForUpdate();
    const first = await controller.downloadAndInstall();
    expect(first.phase).toBe("downloading");

    active = true;
    const second = await controller.downloadAndInstall();
    expect(second.phase).toBe("downloading");
    expect(controller.currentState().phase).toBe("downloading");

    releaseDownload();
    await new Promise((r) => setTimeout(r, 20));
    expect(mock.stats().quitCalls).toBe(0);
    controller.dispose();
  });

  test("aborts restart when jobs start during update download", async () => {
    let active = false;
    const mock = createMockUpdater({
      downloadBehavior: async (callbacks) => {
        callbacks?.onProgress?.({ percent: 50, message: "Downloading update..." });
        active = true;
      },
    });
    const controller = createAppUpdaterController({
      updater: mock.backend,
      hasActiveJobs: () => active,
      onStateChange: () => {},
    });

    await controller.checkForUpdate();
    await controller.downloadAndInstall();
    await new Promise((r) => setTimeout(r, 20));

    expect(mock.stats().quitCalls).toBe(0);
    expect(controller.currentState().phase).toBe("error");
    expect(controller.currentState().error).toContain("Finish or cancel active jobs");
    controller.dispose();
  });
});
