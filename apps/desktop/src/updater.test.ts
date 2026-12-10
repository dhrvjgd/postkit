import { describe, expect, test } from "bun:test";

import type { AppUpdateState } from "@postkit/media";
import type { UpdateStatusEntry } from "electrobun/main";

import {
  createAppUpdaterController,
  type UpdaterBackend,
  type UpdaterUpdateInfo,
} from "./updater.js";

function createMockUpdater(overrides?: {
  baseUrl?: string;
  updateAuthority?: "direct" | "external" | "none";
  checkResult?: UpdaterUpdateInfo;
  downloadBehavior?: (
    emit: (entry: UpdateStatusEntry) => void,
    setUpdateInfo: (next: UpdaterUpdateInfo) => void,
  ) => Promise<void>;
  applyBehavior?: (
    emit: (entry: UpdateStatusEntry) => void,
    setUpdateInfo: (next: UpdaterUpdateInfo) => void,
  ) => Promise<void>;
}) {
  let listener: ((entry: UpdateStatusEntry) => void) | null = null;
  let info: UpdaterUpdateInfo = {
    version: "",
    hash: "",
    updateAvailable: false,
    updateReady: false,
    error: "",
  };
  let checkCalls = 0;
  let applyCalls = 0;

  const backend: UpdaterBackend = {
    async getLocalInfo() {
      return {
        version: "0.3.0",
        baseUrl: overrides?.baseUrl ?? "https://releases.example.com",
        updateAuthority: overrides?.updateAuthority ?? "direct",
      };
    },
    async checkForUpdate() {
      checkCalls++;
      info = overrides?.checkResult ?? {
        version: "0.4.0",
        hash: "newhash",
        updateAvailable: true,
        updateReady: false,
        error: "",
      };
      return info;
    },
    async downloadUpdate() {
      const emit = (entry: UpdateStatusEntry) => listener?.(entry);
      const setInfo = (next: UpdaterUpdateInfo) => {
        info = next;
      };
      if (overrides?.downloadBehavior) {
        await overrides.downloadBehavior(emit, setInfo);
        return;
      }
      emit({
        status: "download-progress",
        message: "Downloading update...",
        timestamp: Date.now(),
        details: { bytesDownloaded: 50, totalBytes: 200 },
      });
      emit({
        status: "download-complete",
        message: "Done",
        timestamp: Date.now(),
        details: { bytesDownloaded: 200, totalBytes: 200 },
      });
      info = { ...info, updateReady: true };
    },
    async applyUpdate() {
      applyCalls++;
      const emit = (entry: UpdateStatusEntry) => listener?.(entry);
      const setInfo = (next: UpdaterUpdateInfo) => {
        info = next;
      };
      if (overrides?.applyBehavior) {
        await overrides.applyBehavior(emit, setInfo);
      }
    },
    updateInfo() {
      return info;
    },
    onStatusChange(cb) {
      listener = cb;
    },
  };

  return {
    backend,
    stats: () => ({ checkCalls, applyCalls }),
  };
}

describe("createAppUpdaterController", () => {
  test("stays idle and skips network check when release baseUrl is unset", async () => {
    const mock = createMockUpdater({ baseUrl: "" });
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

  test("checks, streams download progress, and triggers applyUpdate automatically", async () => {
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
    expect(mock.stats().applyCalls).toBe(1);
    expect(states.some((s) => s.phase === "downloading" && s.percent === 25)).toBe(true);
    expect(states.some((s) => s.phase === "installing" && s.percent === 100)).toBe(true);
    controller.dispose();
  });

  test("preserves detailed status error when download fails without updateReady", async () => {
    const states: AppUpdateState[] = [];
    const mock = createMockUpdater({
      downloadBehavior: async (emit, setInfo) => {
        emit({
          status: "error",
          message: "Network timeout",
          timestamp: Date.now(),
          details: { errorMessage: "TLS handshake timed out" },
        });
        setInfo({
          version: "0.4.0",
          hash: "newhash",
          updateAvailable: true,
          updateReady: false,
          error: "",
        });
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

    expect(mock.stats().applyCalls).toBe(0);
    expect(controller.currentState().phase).toBe("error");
    expect(controller.currentState().error).toBe("TLS handshake timed out");
    controller.dispose();
  });

  test("recovers to error state if applyUpdate fails to restart the process", async () => {
    const mock = createMockUpdater();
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
    expect(mock.stats().applyCalls).toBe(0);
    controller.dispose();
  });
});
