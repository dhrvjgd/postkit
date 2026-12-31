import type { AppUpdateState } from "@postkit/media";

export interface UpdaterCheckResult {
  readonly updateAvailable: boolean;
  readonly version: string;
}

export interface UpdaterDownloadProgress {
  readonly percent?: number;
  readonly bytesDownloaded?: number;
  readonly totalBytes?: number;
  readonly message?: string;
}

export interface UpdaterDownloadCallbacks {
  readonly onProgress?: (progress: UpdaterDownloadProgress) => void;
}

export interface UpdaterBackend {
  readonly configured: boolean;
  readonly currentVersion: string;
  checkForUpdate(): Promise<UpdaterCheckResult>;
  downloadUpdate(callbacks?: UpdaterDownloadCallbacks): Promise<void>;
  quitAndInstall(): void | Promise<void>;
  onError?(listener: ((error: Error) => void) | null): void;
}

export interface AppUpdaterControllerOptions {
  readonly updater: UpdaterBackend;
  readonly hasActiveJobs: () => boolean;
  readonly onStateChange: (state: AppUpdateState) => void;
  readonly applyTimeoutMs?: number;
}

/**
 * Coordinates update checks, download progress, and automatic restart while guarding
 * against duplicate checks, active conversions, and stuck install states.
 */
export function createAppUpdaterController(options: AppUpdaterControllerOptions) {
  const { updater, hasActiveJobs, onStateChange } = options;
  const applyTimeoutMs = options.applyTimeoutMs ?? 6000;

  let state: AppUpdateState = {
    configured: false,
    currentVersion: "",
    phase: "idle",
  };
  let hasCheckedOnStartup = false;
  let errorListenerAttached = false;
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

  function handleBackendError(error: Error): void {
    // checkForUpdate() and downloadUpdate() already reject their promises;
    // quitAndInstall() reports sync/async spawn failures only via the error event.
    if (state.phase !== "installing") return;
    clearApplyTimeout();
    publish({
      phase: "error",
      message: undefined,
      error: error.message || "Update install failed.",
    });
  }

  function ensureInitialized(): AppUpdateState {
    if (!errorListenerAttached && updater.onError) {
      errorListenerAttached = true;
      updater.onError(handleBackendError);
    }
    let configured = false;
    let currentVersion = state.currentVersion;
    try {
      configured = Boolean(updater.configured);
      currentVersion = updater.currentVersion;
    } catch {
      // Ignore initialization failures and keep the current state.
    }

    if (state.configured === configured && state.currentVersion === currentVersion) {
      return state;
    }
    return publish({ configured, currentVersion });
  }

  async function checkForUpdate(): Promise<AppUpdateState> {
    if (checkPromise) return checkPromise;

    const task = (async () => {
      hasCheckedOnStartup = true;
      const current = ensureInitialized();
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
    const current = ensureInitialized();
    if (current.configured && !hasCheckedOnStartup && current.phase === "idle") {
      void checkForUpdate();
    }
    return state;
  }

  async function runDownloadAndInstall(): Promise<void> {
    try {
      await updater.downloadUpdate({
        onProgress: (progress) => {
          if (state.phase !== "downloading" && state.phase !== "installing") return;
          const percent =
            progress.percent !== undefined && Number.isFinite(progress.percent)
              ? Math.min(100, Math.max(0, progress.percent))
              : state.percent;
          const message =
            progress.message ??
            (percent !== undefined && percent >= 100
              ? "Download complete. Preparing restart..."
              : "Downloading update...");
          publish({
            phase: "downloading",
            message,
            percent,
            bytesDownloaded: progress.bytesDownloaded ?? state.bytesDownloaded,
            totalBytes: progress.totalBytes ?? state.totalBytes,
            error: undefined,
          });
        },
      });

      if (hasActiveJobs()) {
        clearApplyTimeout();
        publish({
          phase: "error",
          message: undefined,
          error: "Finish or cancel active jobs before restarting to install the update.",
        });
        return;
      }

      publish({
        phase: "installing",
        message: "Installing update and restarting...",
        percent: 100,
        error: undefined,
      });

      await updater.quitAndInstall();

      if (state.phase !== "installing") {
        return;
      }

      // If quitAndInstall didn't terminate the app within applyTimeoutMs, exit the
      // non-closable "installing" state so the user is not soft-locked.
      clearApplyTimeout();
      applyTimeout = setTimeout(() => {
        applyTimeout = undefined;
        if (state.phase === "installing") {
          publish({
            phase: "error",
            message: undefined,
            error:
              state.error || "Could not restart automatically. Please close and reopen PostKit.",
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
    const current = ensureInitialized();
    if (!current.configured) return current;
    if (downloadInFlight || current.phase === "downloading" || current.phase === "installing") {
      return current;
    }
    if (hasActiveJobs()) {
      return publish({
        phase: "error",
        error: "Finish or cancel active conversions before updating.",
      });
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
    if (errorListenerAttached) {
      errorListenerAttached = false;
      updater.onError?.(null);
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
