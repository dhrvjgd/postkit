import { existsSync } from "node:fs";
import { join } from "node:path";

import { app } from "electron";
import { autoUpdater, type ProgressInfo } from "electron-updater";

import type {
  UpdaterBackend,
  UpdaterDownloadCallbacks,
} from "./updater.js";

function resolveReleaseUrl(): string | null {
  const value = process.env["POSTKIT_RELEASE_URL"]?.trim();
  return value || null;
}

function hasPackagedUpdateConfig(): boolean {
  if (!app.isPackaged) return false;
  try {
    return existsSync(join(process.resourcesPath, "app-update.yml"));
  } catch {
    return false;
  }
}

export function createElectronUpdaterBackend(): UpdaterBackend {
  const releaseUrl = resolveReleaseUrl();
  const configured = Boolean(releaseUrl) || hasPackagedUpdateConfig();
  let errorHandler: ((error: Error) => void) | null = null;

  if (configured) {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.autoRunAppAfterInstall = true;
    autoUpdater.disableWebInstaller = true;
    if (process.platform === "win32") {
      // GitHub's releases/latest/download endpoint only hosts the latest blockmap,
      // so Windows differential lookups for the previous version always 404.
      autoUpdater.disableDifferentialDownload = true;
    }
    if (releaseUrl) {
      if (!app.isPackaged) {
        autoUpdater.forceDevUpdateConfig = true;
      }
      autoUpdater.setFeedURL(releaseUrl);
    }
  }

  return {
    get configured() {
      return configured;
    },
    get currentVersion() {
      return app.getVersion();
    },
    onError(listener) {
      if (errorHandler) {
        autoUpdater.removeListener("error", errorHandler);
        errorHandler = null;
      }
      if (listener) {
        errorHandler = (error) => {
          listener(error instanceof Error ? error : new Error(String(error)));
        };
        autoUpdater.on("error", errorHandler);
      }
    },
    async checkForUpdate() {
      const result = await autoUpdater.checkForUpdates();
      if (!result) {
        return { updateAvailable: false, version: "" };
      }
      return {
        updateAvailable: result.isUpdateAvailable,
        version: result.updateInfo.version ?? "",
      };
    },
    async downloadUpdate(callbacks?: UpdaterDownloadCallbacks) {
      const onProgress = (info: ProgressInfo) => {
        callbacks?.onProgress?.({
          percent: info.percent,
          bytesDownloaded: info.transferred,
          totalBytes: info.total,
          message: "Downloading update...",
        });
      };

      autoUpdater.on("download-progress", onProgress);
      try {
        await autoUpdater.downloadUpdate();
      } finally {
        autoUpdater.removeListener("download-progress", onProgress);
      }

      callbacks?.onProgress?.({
        percent: 100,
        message: "Download complete. Preparing restart...",
      });
    },
    quitAndInstall() {
      autoUpdater.quitAndInstall(false, true);
    },
  };
}
