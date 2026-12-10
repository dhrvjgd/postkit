import type { AppUpdateState } from "@postkit/media";
import type { UpdateStatusEntry, UpdateStatusType } from "electrobun/main";

export interface UpdaterLocalInfo {
  readonly version: string;
  readonly baseUrl: string;
  readonly managed?: {
    readonly appId: string;
    readonly apiUrl?: string;
    readonly baseUrl?: string;
  };
  readonly updateAuthority?: "direct" | "external" | "none";
}

export interface UpdaterUpdateInfo {
  readonly version: string;
  readonly hash: string;
  readonly updateAvailable: boolean;
  readonly updateReady: boolean;
  readonly error: string;
}

export interface UpdaterBackend {
  getLocalInfo(): Promise<UpdaterLocalInfo>;
  checkForUpdate(): Promise<UpdaterUpdateInfo>;
  downloadUpdate(): Promise<void>;
  applyUpdate(): Promise<void>;
  updateInfo(): UpdaterUpdateInfo;
  onStatusChange(listener: ((entry: UpdateStatusEntry) => void) | null): void;
}

export interface AppUpdaterControllerOptions {
  readonly updater: UpdaterBackend;
  readonly hasActiveJobs: () => boolean;
  readonly onStateChange: (state: AppUpdateState) => void;
  readonly applyTimeoutMs?: number;
}

const DOWNLOADING_UPDATE_STATUSES = new Set<UpdateStatusType>([
  "downloading",
  "download-starting",
  "checking-local-tar",
  "local-tar-found",
  "local-tar-missing",
  "fetching-patch",
  "patch-found",
  "patch-not-found",
  "downloading-patch",
  "applying-patch",
  "patch-applied",
  "patch-failed",
  "extracting-version",
  "patch-chain-complete",
  "downloading-full-bundle",
  "download-progress",
  "decompressing",
]);

const INSTALLING_UPDATE_STATUSES = new Set<UpdateStatusType>([
  "applying",
  "extracting",
  "replacing-app",
  "launching-new-version",
  "complete",
]);

/**
 * Coordinates Electrobun update checks, streaming download progress, and automatic
 * restart upon completion while guarding against duplicate checks and stuck states.
 */
export function createAppUpdaterController(options: AppUpdaterControllerOptions) {
  const { updater, hasActiveJobs, onStateChange } = options;
  const applyTimeoutMs = options.applyTimeoutMs ?? 6000;

  let state: AppUpdateState = {
    configured: false,
    currentVersion: "",
    phase: "idle",
  };
  let listenerAttached = false;
  let hasCheckedOnStartup = false;
  let checkPromise: Promise<AppUpdateState> | null = null;
  let downloadInFlight = false;
  let applyTimeout: ReturnType<typeof setTimeout> | undefined;

  function clearApplyTimeout(): void {
    if (applyTimeout) {
      clearTimeout(applyTimeout);
      applyTimeout = undefined;
    }
  }

  function publish(patch: Partial<AppUpdateState>): AppUpdateState {
    state = { ...state, ...patch };
    onStateChange(state);
    return state;
  }

  function handleStatusEntry(entry: UpdateStatusEntry): void {
    if (state.phase !== "downloading" && state.phase !== "installing") {
      return;
    }

    const details = entry.details;
    const bytesDownloaded = details?.bytesDownloaded;
    const totalBytes = details?.totalBytes;
    let percent = state.percent;

    if (bytesDownloaded !== undefined && totalBytes !== undefined && totalBytes > 0) {
      percent = Math.min(100, Math.max(0, (bytesDownloaded / totalBytes) * 100));
    } else if (details?.progress !== undefined && Number.isFinite(details.progress)) {
      percent = Math.min(100, Math.max(0, details.progress));
    }

    if (entry.status === "error") {
      clearApplyTimeout();
      publish({
        phase: "error",
        message: entry.message,
        error: details?.errorMessage || entry.message || "Update failed.",
      });
      return;
    }

    if (entry.status === "download-complete") {
      publish({
        phase: "downloading",
        message: "Download complete. Preparing restart...",
        percent: 100,
        bytesDownloaded,
        totalBytes,
        error: undefined,
      });
      return;
    }

    if (INSTALLING_UPDATE_STATUSES.has(entry.status)) {
      publish({
        phase: "installing",
        message: entry.message || "Installing update and restarting...",
        percent: 100,
        error: undefined,
      });
      return;
    }

    if (DOWNLOADING_UPDATE_STATUSES.has(entry.status)) {
      publish({
        phase: "downloading",
        message: entry.message || "Downloading update...",
        percent,
        bytesDownloaded,
        totalBytes,
        error: undefined,
      });
    }
  }

  async function ensureInitialized(): Promise<AppUpdateState> {
    try {
      const localInfo = await updater.getLocalInfo();
      const configured =
        localInfo.updateAuthority !== "none" &&
        (Boolean(localInfo.baseUrl) || Boolean(localInfo.managed));

      if (!listenerAttached) {
        listenerAttached = true;
        updater.onStatusChange(handleStatusEntry);
      }

      return publish({
        configured,
        currentVersion: localInfo.version,
      });
    } catch {
      return state;
    }
  }

  async function checkForUpdate(): Promise<AppUpdateState> {
    if (checkPromise) return checkPromise;

    const task = (async () => {
      hasCheckedOnStartup = true;
      const current = await ensureInitialized();
      if (!current.configured) return current;
      if (current.phase === "downloading" || current.phase === "installing") {
        return current;
      }

      publish({ phase: "checking", error: undefined });
      try {
        const info = await updater.checkForUpdate();
        if (state.phase === "downloading" || state.phase === "installing") {
          return state;
        }
        if (info.updateAvailable) {
          return publish({
            phase: "available",
            availableVersion: info.version || undefined,
            message: undefined,
            error: undefined,
          });
        }
        return publish({
          phase: "idle",
          availableVersion: undefined,
          message: undefined,
          error: undefined,
        });
      } catch {
        if (state.phase === "checking") {
          return publish({ phase: "idle" });
        }
        return state;
      }
    })();

    checkPromise = task;
    try {
      return await task;
    } finally {
      checkPromise = null;
    }
  }

  async function getState(): Promise<AppUpdateState> {
    const current = await ensureInitialized();
    if (current.configured && !hasCheckedOnStartup && current.phase === "idle") {
      void checkForUpdate();
    }
    return state;
  }

  async function runDownloadAndInstall(): Promise<void> {
    try {
      await updater.downloadUpdate();
      const info = updater.updateInfo();
      if (!info.updateReady || info.error) {
        clearApplyTimeout();
        publish({
          phase: "error",
          message: undefined,
          error: info.error || state.error || "Update download failed.",
        });
        return;
      }

      publish({
        phase: "installing",
        message: "Installing update and restarting...",
        percent: 100,
        error: undefined,
      });

      await updater.applyUpdate();
      const postApplyInfo = updater.updateInfo();
      if (postApplyInfo.error) {
        clearApplyTimeout();
        publish({
          phase: "error",
          message: undefined,
          error: postApplyInfo.error,
        });
        return;
      }

      // If quitAfterApproval didn't terminate the app within applyTimeoutMs,
      // exit the non-closable "installing" state so the user is not soft-locked.
      clearApplyTimeout();
      applyTimeout = setTimeout(() => {
        applyTimeout = undefined;
        if (state.phase === "installing") {
          publish({
            phase: "error",
            message: undefined,
            error:
              updater.updateInfo().error ||
              state.error ||
              "Could not restart automatically. Please close and reopen PostKit.",
          });
        }
      }, applyTimeoutMs);
      applyTimeout.unref?.();
    } catch (error) {
      clearApplyTimeout();
      publish({
        phase: "error",
        message: undefined,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      downloadInFlight = false;
    }
  }

  async function downloadAndInstall(): Promise<AppUpdateState> {
    const current = await ensureInitialized();
    if (!current.configured) return current;
    if (hasActiveJobs()) {
      return publish({
        phase: "error",
        error: "Finish or cancel active conversions before updating.",
      });
    }
    if (downloadInFlight || current.phase === "downloading" || current.phase === "installing") {
      return current;
    }

    downloadInFlight = true;
    clearApplyTimeout();
    publish({
      phase: "downloading",
      message: "Starting update download...",
      percent: 0,
      bytesDownloaded: undefined,
      totalBytes: undefined,
      error: undefined,
    });
    void runDownloadAndInstall();
    return state;
  }

  function dispose(): void {
    clearApplyTimeout();
    if (listenerAttached) {
      listenerAttached = false;
      updater.onStatusChange(null);
    }
  }

  return {
    getState,
    checkForUpdate,
    downloadAndInstall,
    currentState: () => state,
    dispose,
  };
}
