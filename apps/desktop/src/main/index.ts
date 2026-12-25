import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { electronApp, is, optimizer } from "@electron-toolkit/utils";
import {
  type BatchConvertOptions,
  type BatchConvertResult,
  type BatchSeparateOptions,
  type BatchTranscribeOptions,
  type BatchTranscribeResult,
  convertBatchHdrToSdr,
  deleteAlignerModel,
  deleteSeparationModel,
  deleteWhisperModel,
  downloadAlignerModel,
  downloadSeparationModel,
  downloadWhisperModel,
  ensureBsRoformerBinary,
  ensureFuseAlignBinary,
  ensureToolchain,
  ensureWhisperBinary,
  getToolchainStatus,
  getTranscribeStatus,
  getVocalSeparatorStatus,
  isTranscriptFilePath,
  type ProbeFileResult,
  probeMediaSettled,
  probeVideosSettled,
  readTranscriptFile,
  type SeparationModelId,
  ToolchainLive,
  transcribeBatchMedia,
  type WhisperModelId,
} from "@postkit/media";
import {
  POSTKIT_EVENT_CHANNEL,
  POSTKIT_REQUEST_CHANNEL,
  type PostkitEventName,
  type PostkitEventPayload,
  type PostkitRequestName,
} from "@postkit/media/rpc";
import { Cause, Effect, Exit, Fiber } from "effect";
import type { Cause as EffectCause, Exit as EffectExit, Fiber as EffectFiber } from "effect";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  Notification,
  type OpenDialogOptions,
  shell,
  type UtilityProcess,
  utilityProcess,
} from "electron";

import icon from "../../resources/icon.png?asset";
import { createElectronUpdaterBackend } from "./electron-updater.js";
import type { SeparateWorkerEvent } from "./separate-worker.js";
import { createAppUpdaterController } from "./updater.js";

if (process.platform === "linux" && !process.env["GTK_USE_PORTAL"]) {
  process.env["GTK_USE_PORTAL"] = "1";
}

const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const MIN_WINDOW_WIDTH = 680;
const MIN_WINDOW_HEIGHT = 640;
const DEFAULT_WINDOW_WIDTH = 940;
const DEFAULT_WINDOW_HEIGHT = 720;

type AppUpdaterController = ReturnType<typeof createAppUpdaterController>;

const activeJobs = new Map<string, EffectFiber.Fiber<unknown, unknown>>();
const activeSeparationWorkers = new Map<
  string,
  { worker: UtilityProcess; finished: boolean; cancelling: boolean }
>();

let mainWindow: BrowserWindow | null = null;
let updaterController: AppUpdaterController | null = null;
let updateCheckTimer: ReturnType<typeof setInterval> | null = null;

function configureBundledFuseAlignPath(): void {
  if (process.env["POSTKIT_FUSEALIGN_PATH"]?.trim()) return;
  const exeName = process.platform === "win32" ? "fusealign-cli.exe" : "fusealign-cli";
  const osName =
    process.platform === "win32" ? "win" : process.platform === "darwin" ? "mac" : "linux";
  const candidates = [
    join(process.resourcesPath, "fusealign", exeName),
    join(app.getAppPath(), "resources", "fusealign", `${osName}-${process.arch}`, exeName),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      process.env["POSTKIT_FUSEALIGN_PATH"] = candidate;
      return;
    }
  }
}

function normalizeNativePath(filePath: string): string {
  const trimmed = filePath.trim();
  if (process.platform === "win32" && /^[A-Za-z]:$/.test(trimmed)) {
    return `${trimmed}\\`;
  }
  return resolve(trimmed);
}

function sendEvent<K extends PostkitEventName>(event: K, payload: PostkitEventPayload<K>): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
    window.webContents.send(POSTKIT_EVENT_CHANNEL, event, payload);
  }
}

function cancelAllActiveJobs(): void {
  for (const [jobId, fiber] of activeJobs.entries()) {
    activeJobs.delete(jobId);
    Effect.runFork(Fiber.interrupt(fiber));
  }
  for (const [jobId, entry] of activeSeparationWorkers.entries()) {
    activeSeparationWorkers.delete(jobId);
    entry.cancelling = true;
    try {
      entry.worker.postMessage({ type: "cancel" });
      entry.worker.kill();
    } catch {
      // Worker may already have exited.
    }
  }
}

function formatCauseMessage(cause: EffectCause.Cause<unknown>): string {
  const squashed = Cause.squash(cause);
  if (
    squashed &&
    typeof squashed === "object" &&
    "message" in squashed &&
    typeof squashed.message === "string"
  ) {
    return squashed.message;
  }
  return Cause.pretty(cause);
}

function showNotification(title: string, body: string): void {
  try {
    if (!Notification.isSupported()) return;
    new Notification({ title, body }).show();
  } catch {
    // Ignore notification delivery errors on environments without a notification daemon.
  }
}

function notifyRejectedFiles(results: readonly ProbeFileResult[], allowAudio = false): void {
  const rejected = results.filter(
    (entry): entry is Extract<ProbeFileResult, { ok: false }> => !entry.ok,
  );
  if (rejected.length === 0) return;

  const expected = allowAudio ? "video or audio" : "video";
  if (rejected.length === 1 && rejected[0]) {
    showNotification("Unsupported file", `${rejected[0].fileName} is not a ${expected} file.`);
    return;
  }

  const names = rejected
    .slice(0, 3)
    .map((r) => r.fileName)
    .join(", ");
  const suffix = rejected.length > 3 ? ` +${rejected.length - 3} more` : "";
  showNotification(
    `${rejected.length} files rejected`,
    `Only ${expected} files are supported: ${names}${suffix}`,
  );
}

async function openDialog(options: OpenDialogOptions) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return dialog.showOpenDialog(mainWindow, options);
  }
  return dialog.showOpenDialog(options);
}

async function cancelJobById(jobId?: string): Promise<{ cancelled: boolean }> {
  if (!jobId) return { cancelled: false };
  const fiber = activeJobs.get(jobId);
  if (!fiber) return { cancelled: false };
  activeJobs.delete(jobId);
  await Effect.runPromise(Fiber.interrupt(fiber));
  return { cancelled: true };
}

function registerIpcHandlers(controller: AppUpdaterController): void {
  ipcMain.handle(
    POSTKIT_REQUEST_CHANNEL,
    async (_event, requestName: PostkitRequestName, params: unknown) => {
      switch (requestName) {
        case "getToolchainStatus":
          return Effect.runPromise(getToolchainStatus());

        case "ensureToolchain": {
          await Effect.runPromise(
            ensureToolchain((progress) => {
              sendEvent("toolchainProgress", progress);
            }),
          );
          return Effect.runPromise(getToolchainStatus());
        }

        case "pickInputFiles": {
          const result = await openDialog({
            defaultPath: homedir(),
            properties: ["openFile", "multiSelections"],
          });
          if (result.canceled || result.filePaths.length === 0) return [];

          const results = await Effect.runPromise(
            probeVideosSettled(result.filePaths).pipe(Effect.provide(ToolchainLive)),
          );
          notifyRejectedFiles(results, false);
          return results;
        }

        case "pickMediaFiles": {
          const result = await openDialog({
            defaultPath: homedir(),
            properties: ["openFile", "multiSelections"],
          });
          if (result.canceled || result.filePaths.length === 0) return [];

          const results = await Effect.runPromise(
            probeMediaSettled(result.filePaths).pipe(Effect.provide(ToolchainLive)),
          );
          notifyRejectedFiles(results, true);
          return results;
        }

        case "pickTranscribeFiles": {
          const result = await openDialog({
            defaultPath: homedir(),
            properties: ["openFile", "multiSelections"],
          });
          if (result.canceled || result.filePaths.length === 0) {
            return { mediaResults: [], transcriptPaths: [] };
          }

          const transcriptPaths: string[] = [];
          const mediaPaths: string[] = [];
          for (const p of result.filePaths) {
            if (isTranscriptFilePath(p)) transcriptPaths.push(p);
            else mediaPaths.push(p);
          }

          const mediaResults =
            mediaPaths.length > 0
              ? await Effect.runPromise(
                  probeMediaSettled(mediaPaths).pipe(Effect.provide(ToolchainLive)),
                )
              : [];
          if (mediaResults.length > 0) {
            notifyRejectedFiles(mediaResults, true);
          }
          return { mediaResults, transcriptPaths };
        }

        case "readTranscriptFile": {
          const { filePath } = params as { filePath: string };
          return Effect.runPromise(readTranscriptFile(filePath));
        }

        case "probeFiles": {
          const { filePaths } = (params ?? {}) as { filePaths?: string[] };
          if (!Array.isArray(filePaths) || filePaths.length === 0) return [];

          const results = await Effect.runPromise(
            probeVideosSettled(filePaths).pipe(Effect.provide(ToolchainLive)),
          );
          notifyRejectedFiles(results, false);
          return results;
        }

        case "probeMediaFiles": {
          const { filePaths } = (params ?? {}) as { filePaths?: string[] };
          if (!Array.isArray(filePaths) || filePaths.length === 0) return [];

          const results = await Effect.runPromise(
            probeMediaSettled(filePaths).pipe(Effect.provide(ToolchainLive)),
          );
          notifyRejectedFiles(results, true);
          return results;
        }

        case "pickOutputFolder": {
          const { startingFolder } = (params ?? {}) as { startingFolder?: string };
          const result = await openDialog({
            defaultPath: startingFolder ? normalizeNativePath(startingFolder) : homedir(),
            properties: ["openDirectory", "createDirectory"],
          });
          if (result.canceled) return null;
          return result.filePaths[0] ?? null;
        }

        case "startBatchConversion": {
          const options = params as BatchConvertOptions;
          const jobId = randomUUID();

          const fiber = Effect.runFork(
            convertBatchHdrToSdr(options, {
              onItemStart: (itemId) => {
                sendEvent("batchItemStart", { jobId, itemId });
              },
              onItemProgress: (itemId, progress) => {
                sendEvent("batchItemProgress", { jobId, itemId, ...progress });
              },
              onItemComplete: (itemId, result) => {
                sendEvent("batchItemComplete", { jobId, itemId, ...result });
              },
              onItemError: (itemId, message) => {
                sendEvent("batchItemError", { jobId, itemId, message });
              },
            }).pipe(Effect.provide(ToolchainLive)),
          );

          activeJobs.set(jobId, fiber);
          fiber.addObserver((exit: EffectExit.Exit<BatchConvertResult, unknown>) => {
            activeJobs.delete(jobId);
            if (Exit.isSuccess(exit)) {
              sendEvent("batchComplete", { jobId, ...exit.value });
              return;
            }
            const cancelled = Cause.hasInterruptsOnly(exit.cause);
            sendEvent("batchCancelled", {
              jobId,
              message: cancelled ? "Conversion cancelled" : formatCauseMessage(exit.cause),
            });
          });

          return { jobId };
        }

        case "cancelConversion": {
          const { jobId } = (params ?? {}) as { jobId?: string };
          return cancelJobById(jobId);
        }

        case "getTranscribeStatus":
          return Effect.runPromise(getTranscribeStatus());

        case "ensureWhisperBinary":
          return Effect.runPromise(
            ensureWhisperBinary((progress) => {
              sendEvent("whisperSetupProgress", progress);
            }),
          );

        case "downloadWhisperModel": {
          const { modelId } = params as { modelId: WhisperModelId };
          return Effect.runPromise(
            downloadWhisperModel(modelId, (progress) => {
              sendEvent("whisperSetupProgress", progress);
            }),
          );
        }

        case "deleteWhisperModel": {
          const { modelId } = params as { modelId: WhisperModelId };
          return Effect.runPromise(deleteWhisperModel(modelId));
        }

        case "ensureFuseAlignBinary":
          return Effect.runPromise(
            ensureFuseAlignBinary((progress) => {
              sendEvent("whisperSetupProgress", progress);
            }),
          );

        case "downloadAlignerModel":
          return Effect.runPromise(
            downloadAlignerModel((progress) => {
              sendEvent("whisperSetupProgress", progress);
            }),
          );

        case "deleteAlignerModel":
          return Effect.runPromise(deleteAlignerModel());

        case "startBatchTranscribe": {
          const options = params as BatchTranscribeOptions;
          const jobId = randomUUID();

          const fiber = Effect.runFork(
            transcribeBatchMedia(options, {
              onItemStart: (itemId) => {
                sendEvent("transcribeItemStart", { jobId, itemId });
              },
              onItemProgress: (itemId, progress) => {
                sendEvent("transcribeItemProgress", { jobId, itemId, ...progress });
              },
              onItemComplete: (itemId, result) => {
                sendEvent("transcribeItemComplete", { jobId, itemId, ...result });
              },
              onItemError: (itemId, message) => {
                sendEvent("transcribeItemError", { jobId, itemId, message });
              },
            }).pipe(Effect.provide(ToolchainLive)),
          );

          activeJobs.set(jobId, fiber);
          fiber.addObserver((exit: EffectExit.Exit<BatchTranscribeResult, unknown>) => {
            activeJobs.delete(jobId);
            if (Exit.isSuccess(exit)) {
              sendEvent("transcribeBatchComplete", { jobId, ...exit.value });
              return;
            }
            const cancelled = Cause.hasInterruptsOnly(exit.cause);
            sendEvent("transcribeBatchCancelled", {
              jobId,
              message: cancelled ? "Transcription cancelled" : formatCauseMessage(exit.cause),
            });
          });

          return { jobId };
        }

        case "cancelTranscribe": {
          const { jobId } = (params ?? {}) as { jobId?: string };
          return cancelJobById(jobId);
        }

        case "getVocalSeparatorStatus":
          return Effect.runPromise(getVocalSeparatorStatus());

        case "ensureBsRoformerBinary":
          return Effect.runPromise(
            ensureBsRoformerBinary((progress) => {
              sendEvent("separationSetupProgress", progress);
            }),
          );

        case "downloadSeparationModel": {
          const { modelId } = params as { modelId: SeparationModelId };
          return Effect.runPromise(
            downloadSeparationModel(modelId, (progress) => {
              sendEvent("separationSetupProgress", progress);
            }),
          );
        }

        case "deleteSeparationModel": {
          const { modelId } = params as { modelId: SeparationModelId };
          return Effect.runPromise(deleteSeparationModel(modelId));
        }

        case "startBatchSeparation": {
          const options = params as BatchSeparateOptions;
          const jobId = randomUUID();
          const workerPath = join(__dirname, "separate-worker.js");
          const worker = utilityProcess.fork(workerPath, [], {
            serviceName: "PostKit Stem Separator",
          });
          const entry = { worker, finished: false, cancelling: false };
          activeSeparationWorkers.set(jobId, entry);

          const finishWithError = (_cancelled: boolean, message: string) => {
            if (entry.finished) return;
            entry.finished = true;
            activeSeparationWorkers.delete(jobId);
            sendEvent("separateBatchCancelled", { jobId, message });
          };

          worker.on("message", (raw: unknown) => {
            const msg = raw as SeparateWorkerEvent | undefined;
            if (!msg) return;
            switch (msg.type) {
              case "itemStart":
                sendEvent("separateItemStart", { jobId, itemId: msg.itemId });
                break;
              case "itemProgress":
                sendEvent("separateItemProgress", { jobId, itemId: msg.itemId, ...msg.progress });
                break;
              case "itemComplete":
                sendEvent("separateItemComplete", { jobId, itemId: msg.itemId, ...msg.result });
                break;
              case "itemError":
                sendEvent("separateItemError", { jobId, itemId: msg.itemId, message: msg.message });
                break;
              case "batchComplete":
                if (entry.finished) return;
                entry.finished = true;
                activeSeparationWorkers.delete(jobId);
                sendEvent("separateBatchComplete", { jobId, ...msg.result });
                break;
              case "batchError":
                finishWithError(msg.cancelled, msg.message);
                break;
            }
          });

          worker.on("exit", (code) => {
            if (!entry.finished) {
              if (entry.cancelling) {
                finishWithError(true, "Separation cancelled");
              } else {
                finishWithError(
                  false,
                  code === 0
                    ? "Separation worker exited unexpectedly"
                    : `Separation worker exited with code ${code}`,
                );
              }
            }
          });

          worker.postMessage({ type: "start", options });
          return { jobId };
        }

        case "cancelSeparation": {
          const { jobId } = (params ?? {}) as { jobId?: string };
          if (!jobId) return { cancelled: false };
          const entry = activeSeparationWorkers.get(jobId);
          if (!entry) return cancelJobById(jobId);
          entry.cancelling = true;
          try {
            entry.worker.postMessage({ type: "cancel" });
          } catch {
            // Already exited.
          }
          const killTimer = setTimeout(() => {
            if (!entry.finished) {
              try {
                entry.worker.kill();
              } catch {
                // Already exited.
              }
            }
          }, 1500);
          killTimer.unref?.();
          return { cancelled: true };
        }

        case "revealFile": {
          const { filePath } = (params ?? {}) as { filePath?: string };
          if (typeof filePath !== "string" || !filePath.trim()) return;
          shell.showItemInFolder(normalizeNativePath(filePath));
          return;
        }

        case "openFile": {
          const { filePath } = (params ?? {}) as { filePath?: string };
          if (typeof filePath !== "string" || !filePath.trim()) return false;
          try {
            const error = await shell.openPath(normalizeNativePath(filePath));
            return error === "";
          } catch {
            return false;
          }
        }

        case "getUpdateState":
          return controller.getState();

        case "checkForUpdate":
          return controller.checkForUpdate();

        case "downloadAndInstallUpdate":
          return controller.downloadAndInstall();

        default:
          throw new Error(`Unknown PostKit request: ${String(requestName)}`);
      }
    },
  );
}

function createWindow(): void {
  const window = new BrowserWindow({
    title: "PostKit",
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === "linux" ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      sandbox: true,
      devTools: is.dev,
    },
  });

  if (!is.dev) {
    if (process.platform !== "darwin") {
      window.setMenuBarVisibility(false);
      window.removeMenu();
    }
    window.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      const key = input.key.toLowerCase();
      const mod = input.control || input.meta;
      const isReload = key === "f5" || (mod && key === "r");
      const isInspect =
        key === "f12" ||
        (mod && input.shift && (key === "i" || key === "j" || key === "c")) ||
        (input.meta && input.alt && (key === "i" || key === "j" || key === "c")) ||
        (mod && key === "u");
      const isZoom = mod && (key === "0" || key === "+" || key === "=" || key === "-");

      if (isReload || isInspect || isZoom) {
        event.preventDefault();
      }
    });
  }

  mainWindow = window;

  window.on("ready-to-show", () => {
    window.show();
  });

  window.on("close", () => {
    cancelAllActiveJobs();
  });

  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
  });

  window.webContents.setWindowOpenHandler((details) => {
    try {
      const parsed = new URL(details.url);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        void shell.openExternal(parsed.toString());
      }
    } catch {
      // Ignore invalid URLs.
    }
    return { action: "deny" };
  });

  window.webContents.on("will-navigate", (event, url) => {
    const devUrl = is.dev ? process.env["ELECTRON_RENDERER_URL"] : undefined;
    if (devUrl && url.startsWith(devUrl)) return;
    if (url === window.webContents.getURL()) return;
    event.preventDefault();
  });

  if (is.dev && process.env["ELECTRON_RENDERER_URL"]) {
    void window.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    void window.loadFile(join(__dirname, "../renderer/index.html"));
  }
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
      return;
    }
    if (app.isReady()) {
      createWindow();
    }
  });

  void app.whenReady().then(() => {
    electronApp.setAppUserModelId("com.postkit.app");
    configureBundledFuseAlignPath();

    if (!is.dev) {
      if (process.platform === "darwin") {
        Menu.setApplicationMenu(
          Menu.buildFromTemplate([{ role: "appMenu" }, { role: "editMenu" }]),
        );
      } else {
        Menu.setApplicationMenu(null);
      }
    }

    app.on("browser-window-created", (_event, window) => {
      optimizer.watchWindowShortcuts(window);
    });

    updaterController = createAppUpdaterController({
      updater: createElectronUpdaterBackend(),
      hasActiveJobs: () => activeJobs.size > 0 || activeSeparationWorkers.size > 0,
      onStateChange: (nextState) => {
        sendEvent("appUpdateState", nextState);
      },
    });
    const controller = updaterController;

    registerIpcHandlers(controller);

    // Pre-warm toolchain & hardware probe immediately so UI status resolves right away.
    void Effect.runPromise(getToolchainStatus()).catch(() => {});

    createWindow();

    void controller.checkForUpdate().catch(() => {});
    updateCheckTimer = setInterval(() => {
      if (
        activeJobs.size === 0 &&
        activeSeparationWorkers.size === 0 &&
        controller.currentState().phase === "idle"
      ) {
        void controller.checkForUpdate().catch(() => {});
      }
    }, UPDATE_CHECK_INTERVAL_MS);
    updateCheckTimer.unref?.();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on("before-quit", () => {
    cancelAllActiveJobs();
    updaterController?.dispose();
    if (updateCheckTimer) {
      clearInterval(updateCheckTimer);
      updateCheckTimer = null;
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  process.on("SIGINT", cancelAllActiveJobs);
  process.on("SIGTERM", cancelAllActiveJobs);
}
