import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { electronApp, is, optimizer } from "@electron-toolkit/utils";
import {
  type BatchCleanupOptions,
  type BatchCleanupResult,
  type BatchConvertOptions,
  type BatchConvertResult,
  type BatchSeparateOptions,
  type BatchTranscribeOptions,
  type BatchTranscribeResult,
  cleanupAbandonedOutputs,
  cleanupBatchMedia,
  cleanupLegacyManagedBinDir,
  type CleanupModelId,
  convertBatchHdrToSdr,
  deleteAlignerModel,
  deleteCleanupModel,
  deleteSeparationModel,
  deleteStoredModel,
  deleteWhisperModel,
  downloadAlignerModel,
  downloadCleanupModel,
  downloadSeparationModel,
  downloadWhisperModel,
  ensureBsRoformerBinary,
  ensureCrispAsrBinary,
  ensureFuseAlignBinary,
  ensureToolchain,
  ensureWhisperBinary,
  getAudioCleanupStatus,
  getStorageStatus,
  getToolchainStatus,
  getTranscribeStatus,
  getVocalSeparatorStatus,
  isTranscriptFilePath,
  type ProbeFileResult,
  probeMediaSettled,
  readTranscriptFile,
  resolveManagedBinDir,
  type SeparationModelId,
  ToolchainLive,
  transcribeBatchMedia,
  uninstallBsRoformerBinary,
  uninstallCrispAsrBinary,
  uninstallWhisperBinary,
  validateToolchainPaths,
  validateToolchainSelection,
  type WhisperModelId,
} from "@postkit/media";
import {
  type DownloadTarget,
  POSTKIT_EVENT_CHANNEL,
  POSTKIT_REQUEST_CHANNEL,
  type PostkitEventName,
  type PostkitEventPayload,
  type PostkitRequestName,
  type PostkitRequestParams,
} from "@postkit/media/rpc";
import { Cause, Effect, Exit, Fiber } from "effect";
import type { Cause as EffectCause, Exit as EffectExit, Fiber as EffectFiber } from "effect";
import {
  app,
  BrowserWindow,
  clipboard,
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
import { PremiereReleases } from "./premiere-release.js";
import { PremiereBridge } from "./premiere.js";
import type { SeparateWorkerEvent } from "./separate-worker.js";
import { createAppUpdaterController } from "./updater.js";
import { renderInWorker } from "./workflow-process.js";
import { Workflows } from "./workflows.js";

if (process.platform === "linux" && !process.env["GTK_USE_PORTAL"]) {
  process.env["GTK_USE_PORTAL"] = "1";
}

const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const MIN_WINDOW_WIDTH = 680;
const MIN_WINDOW_HEIGHT = 640;
const DEFAULT_WINDOW_WIDTH = 940;
const DEFAULT_WINDOW_HEIGHT = 720;

type AppUpdaterController = ReturnType<typeof createAppUpdaterController>;

interface SeparationWorkerEntry {
  worker: UtilityProcess;
  finished: boolean;
  cancelling: boolean;
  killTimer?: ReturnType<typeof setTimeout>;
  exitPromise: Promise<void>;
}

const activeJobs = new Map<string, EffectFiber.Fiber<unknown, unknown>>();
const activeDownloads = new Map<DownloadTarget, AbortController>();
let settingUpToolchain = false;
const activeSeparationWorkers = new Map<string, SeparationWorkerEntry>();

async function runToolchainSetup<T>(task: () => Promise<T>): Promise<T> {
  if (settingUpToolchain) {
    throw new Error("FFmpeg installation is already in progress.");
  }
  settingUpToolchain = true;
  try {
    return await task();
  } finally {
    settingUpToolchain = false;
  }
}

function assertNotUpdating(controller: AppUpdaterController): void {
  const phase = controller.currentState().phase;
  if (phase === "downloading" || phase === "installing") {
    throw new Error("Wait for the app update to finish.");
  }
}

function assertNoActiveJobs(
  message = "Finish or cancel active jobs before deleting models.",
): void {
  if (hasActiveJobs()) {
    throw new Error(message);
  }
}

function requestSeparationCancel(entry: SeparationWorkerEntry): void {
  if (entry.cancelling) return;
  entry.cancelling = true;
  try {
    entry.worker.postMessage({ type: "cancel" });
  } catch {
    // Worker may already have exited.
  }
  entry.killTimer = setTimeout(() => {
    try {
      entry.worker.kill();
    } catch {
      // Worker may already have exited.
    }
  }, 1500);
  entry.killTimer.unref?.();
}

async function stopAllSeparationWorkers(): Promise<void> {
  const pending: Promise<void>[] = [];
  for (const entry of activeSeparationWorkers.values()) {
    requestSeparationCancel(entry);
    pending.push(entry.exitPromise);
  }
  if (pending.length > 0) {
    await Promise.allSettled(pending);
  }
}

async function runCancellableDownload<T>(
  target: DownloadTarget,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (activeDownloads.has(target)) {
    throw new Error("A download is already in progress.");
  }
  const controller = new AbortController();
  activeDownloads.set(target, controller);
  try {
    return await task(controller.signal);
  } finally {
    if (activeDownloads.get(target) === controller) {
      activeDownloads.delete(target);
    }
  }
}

let mainWindow: BrowserWindow | null = null;
let workflows: Workflows;
let updaterController: AppUpdaterController | null = null;
let updateCheckTimer: ReturnType<typeof setInterval> | null = null;
const hasExternalFfmpegEnv = Boolean(
  process.env["POSTKIT_FFMPEG_PATH"]?.trim() || process.env["POSTKIT_FFPROBE_PATH"]?.trim(),
);

interface SavedToolchainConfig {
  readonly ffmpegPath: string;
  readonly ffprobePath: string;
}

function getSavedToolchainConfigPath(): string {
  return join(app.getPath("userData"), "toolchain.json");
}

function findExistingStartFolder(preferred?: string): string {
  let current = preferred?.trim() ? normalizeNativePath(preferred) : homedir();
  while (current && !existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return homedir();
    current = parent;
  }
  return current || homedir();
}

async function applySavedToolchainConfig(): Promise<void> {
  if (hasExternalFfmpegEnv) return;
  const configPath = getSavedToolchainConfigPath();
  let parsed: Partial<SavedToolchainConfig>;
  try {
    parsed = JSON.parse(await readFile(configPath, "utf8")) as Partial<SavedToolchainConfig>;
  } catch {
    return;
  }

  const ffmpegPath = typeof parsed.ffmpegPath === "string" ? parsed.ffmpegPath.trim() : "";
  const ffprobePath = typeof parsed.ffprobePath === "string" ? parsed.ffprobePath.trim() : "";
  if (!ffmpegPath || !ffprobePath) {
    await rm(configPath, { force: true }).catch(() => {});
    return;
  }

  const valid = await Effect.runPromise(validateToolchainPaths(ffmpegPath, ffprobePath));
  if (valid) {
    process.env["POSTKIT_FFMPEG_PATH"] = valid.ffmpegPath;
    process.env["POSTKIT_FFPROBE_PATH"] = valid.ffprobePath;
  } else {
    await rm(configPath, { force: true }).catch(() => {});
  }
}

async function saveToolchainConfig(
  ffmpegPath: string,
  ffprobePath: string,
  options?: { allowDuringToolchainSetup?: boolean },
): Promise<void> {
  if (hasExternalFfmpegEnv) {
    throw new Error(
      "FFmpeg paths are overridden by POSTKIT_FFMPEG_PATH or POSTKIT_FFPROBE_PATH environment variables.",
    );
  }
  const busy = options?.allowDuringToolchainSetup
    ? activeJobs.size > 0 || activeSeparationWorkers.size > 0 || Boolean(workflows?.busy)
    : hasActiveJobs();
  if (busy) {
    throw new Error("Finish or cancel active jobs before changing FFmpeg.");
  }
  const configPath = getSavedToolchainConfigPath();
  await mkdir(dirname(configPath), { recursive: true });
  const tempPath = `${configPath}.tmp-${randomUUID()}`;
  const payload: SavedToolchainConfig = { ffmpegPath, ffprobePath };
  try {
    await writeFile(tempPath, JSON.stringify(payload, null, 2), "utf8");
    await rename(tempPath, configPath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
  process.env["POSTKIT_FFMPEG_PATH"] = ffmpegPath;
  process.env["POSTKIT_FFPROBE_PATH"] = ffprobePath;
}

async function clearSavedToolchainConfig(): Promise<void> {
  await rm(getSavedToolchainConfigPath(), { force: true }).catch(() => {});
  if (!hasExternalFfmpegEnv) {
    delete process.env["POSTKIT_FFMPEG_PATH"];
    delete process.env["POSTKIT_FFPROBE_PATH"];
  }
}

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

function hasActiveJobs() {
  return (
    activeJobs.size > 0 ||
    activeSeparationWorkers.size > 0 ||
    activeDownloads.size > 0 ||
    settingUpToolchain ||
    Boolean(workflows?.busy)
  );
}

function cancelAllActiveJobs(): void {
  workflows?.cancel();
  for (const controller of activeDownloads.values()) {
    controller.abort();
  }
  for (const [jobId, fiber] of activeJobs.entries()) {
    activeJobs.delete(jobId);
    Effect.runFork(Fiber.interrupt(fiber));
  }
  for (const entry of activeSeparationWorkers.values()) {
    requestSeparationCancel(entry);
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

function reportBatchStop(jobId: string, cause: EffectCause.Cause<unknown>) {
  sendEvent("batchStopped", {
    jobId,
    error: Cause.hasInterruptsOnly(cause) ? undefined : formatCauseMessage(cause),
  });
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

function registerIpcHandlers(controller: AppUpdaterController, premiere: PremiereBridge): void {
  const plugin = new PremiereReleases(join(app.getPath("userData"), "premiere-installers"));
  ipcMain.handle(
    POSTKIT_REQUEST_CHANNEL,
    async (_event, requestName: PostkitRequestName, params: unknown) => {
      switch (requestName) {
        case "getWorkflows":
          return workflows.state;
        case "saveWorkflow":
          return workflows.save(params as PostkitRequestParams<"saveWorkflow">);
        case "deleteWorkflow":
          return workflows.delete((params as PostkitRequestParams<"deleteWorkflow">).id);
        case "startWorkflow":
          return workflows.start(params as PostkitRequestParams<"startWorkflow">);
        case "cancelWorkflow":
          return workflows.cancel((params as PostkitRequestParams<"cancelWorkflow">).id);
        case "pickWavPreset": {
          const result = await openDialog({
            title: "Choose a Premiere Waveform Audio preset",
            properties: ["openFile"],
            filters: [{ name: "Premiere export preset", extensions: ["epr"] }],
          });
          return result.filePaths[0] ?? null;
        }
        case "getPremiereStatus":
          return premiere.status;

        case "setPremiereEnabled":
          return premiere.setEnabled(
            (params as PostkitRequestParams<"setPremiereEnabled">).enabled,
          );

        case "copyPremiereKey":
          clipboard.writeText(premiere.pairingKey);
          return;

        case "checkPremiereRelease":
          return plugin.check((params as PostkitRequestParams<"checkPremiereRelease">).force);

        case "openPremiereInstaller": {
          const { version } = params as PostkitRequestParams<"openPremiereInstaller">;
          const installer = await plugin.prepare(version, premiere.status.pluginVersion);
          const error = await shell.openPath(installer);
          if (error)
            throw new Error(
              "Could not open the installer. Install Adobe Creative Cloud Desktop and try again.",
            );
          return;
        }

        case "finishPremiereHandoff":
          return premiere.finishHandoff(params as PostkitRequestParams<"finishPremiereHandoff">);

        case "sendToPremiere":
          return premiere.send(params as PostkitRequestParams<"sendToPremiere">);

        case "getToolchainStatus":
          return Effect.runPromise(getToolchainStatus());

        case "ensureToolchain": {
          assertNotUpdating(controller);
          const { targetDir } = (params ?? {}) as { targetDir?: string };
          const normalizedTarget = targetDir?.trim() ? normalizeNativePath(targetDir) : undefined;
          if (hasExternalFfmpegEnv && normalizedTarget) {
            throw new Error(
              "FFmpeg paths are overridden by POSTKIT_FFMPEG_PATH or POSTKIT_FFPROBE_PATH environment variables.",
            );
          }
          return runToolchainSetup(async () => {
            const installed = await Effect.runPromise(
              ensureToolchain(
                (progress) => {
                  sendEvent("toolchainProgress", progress);
                },
                normalizedTarget ? { targetDir: normalizedTarget } : undefined,
              ),
            );

            if (!hasExternalFfmpegEnv) {
              const defaultDir = normalizeNativePath(resolveManagedBinDir());
              const installedDir = normalizeNativePath(dirname(installed.ffmpegPath));
              if (normalizedTarget || installedDir !== defaultDir) {
                await saveToolchainConfig(installed.ffmpegPath, installed.ffprobePath, {
                  allowDuringToolchainSetup: true,
                });
              } else {
                await clearSavedToolchainConfig();
              }
            }

            await Effect.runPromise(
              cleanupLegacyManagedBinDir({
                ffmpegPath: installed.ffmpegPath,
                ffprobePath: installed.ffprobePath,
              }),
            );

            return Effect.runPromise(getToolchainStatus());
          });
        }

        case "pickToolchainInstallDir": {
          const { startingFolder } = (params ?? {}) as { startingFolder?: string };
          const result = await openDialog({
            title: "Choose FFmpeg download folder",
            defaultPath: findExistingStartFolder(startingFolder),
            properties: ["openDirectory", "createDirectory"],
          });
          if (result.canceled) return null;
          return result.filePaths[0] ?? null;
        }

        case "pickExistingFfmpeg": {
          const { startingFolder } = (params ?? {}) as { startingFolder?: string };
          const result = await openDialog({
            title: "Select ffmpeg executable",
            defaultPath: findExistingStartFolder(startingFolder),
            properties: ["openFile"],
            ...(process.platform === "win32"
              ? {
                  filters: [
                    { name: "FFmpeg executable", extensions: ["exe"] },
                    { name: "All files", extensions: ["*"] },
                  ],
                }
              : {}),
          });
          if (result.canceled || result.filePaths.length === 0) {
            return { cancelled: true as const };
          }

          const selectedPath = result.filePaths[0]!;
          try {
            const valid = await Effect.runPromise(validateToolchainSelection(selectedPath));
            await saveToolchainConfig(valid.ffmpegPath, valid.ffprobePath);
            await Effect.runPromise(
              cleanupLegacyManagedBinDir({
                ffmpegPath: valid.ffmpegPath,
                ffprobePath: valid.ffprobePath,
              }),
            );
            const status = await Effect.runPromise(getToolchainStatus());
            return { cancelled: false as const, status };
          } catch (err) {
            const status = await Effect.runPromise(getToolchainStatus());
            return {
              cancelled: false as const,
              status,
              error: err instanceof Error ? err.message : String(err),
            };
          }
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
          assertNotUpdating(controller);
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
            reportBatchStop(jobId, exit.cause);
          });

          return { jobId };
        }

        case "cancelConversion": {
          const { jobId } = (params ?? {}) as { jobId?: string };
          return cancelJobById(jobId);
        }

        case "getAudioCleanupStatus":
          return Effect.runPromise(getAudioCleanupStatus());

        case "ensureCrispAsrBinary":
          assertNotUpdating(controller);
          return runCancellableDownload("cleanup", (signal) =>
            Effect.runPromise(
              ensureCrispAsrBinary((progress) => {
                sendEvent("cleanupSetupProgress", progress);
              }, signal),
            ),
          );

        case "downloadCleanupModel": {
          assertNotUpdating(controller);
          const { modelId } = params as { modelId: CleanupModelId };
          return runCancellableDownload("cleanup", (signal) =>
            Effect.runPromise(
              downloadCleanupModel(
                modelId,
                (progress) => {
                  sendEvent("cleanupSetupProgress", progress);
                },
                signal,
              ),
            ),
          );
        }

        case "cancelDownload": {
          const { target } = params as { target: DownloadTarget };
          const controller = activeDownloads.get(target);
          if (!controller) return { cancelled: false };
          controller.abort();
          return { cancelled: true };
        }

        case "deleteCleanupModel": {
          assertNoActiveJobs();
          const { modelId } = params as { modelId: CleanupModelId };
          return Effect.runPromise(deleteCleanupModel(modelId));
        }

        case "uninstallCrispAsrBinary":
          assertNoActiveJobs();
          return Effect.runPromise(uninstallCrispAsrBinary());

        case "startBatchCleanup": {
          assertNotUpdating(controller);
          const options = params as BatchCleanupOptions;
          const jobId = randomUUID();

          const fiber = Effect.runFork(
            cleanupBatchMedia(options, {
              onItemStart: (itemId) => {
                sendEvent("cleanupItemStart", { jobId, itemId });
              },
              onItemProgress: (itemId, progress) => {
                sendEvent("cleanupItemProgress", { jobId, itemId, ...progress });
              },
              onItemComplete: (itemId, result) => {
                sendEvent("cleanupItemComplete", { jobId, itemId, ...result });
              },
              onItemError: (itemId, message) => {
                sendEvent("cleanupItemError", { jobId, itemId, message });
              },
            }).pipe(Effect.provide(ToolchainLive)),
          );

          activeJobs.set(jobId, fiber);
          fiber.addObserver((exit: EffectExit.Exit<BatchCleanupResult, unknown>) => {
            activeJobs.delete(jobId);
            if (Exit.isSuccess(exit)) {
              sendEvent("cleanupBatchComplete", { jobId, ...exit.value });
              return;
            }
            reportBatchStop(jobId, exit.cause);
          });

          return { jobId };
        }

        case "cancelCleanup": {
          const { jobId } = (params ?? {}) as { jobId?: string };
          return cancelJobById(jobId);
        }

        case "getStorageStatus":
          return Effect.runPromise(getStorageStatus());

        case "deleteStoredModel": {
          assertNoActiveJobs();
          const { filePath } = params as { filePath: string };
          return Effect.runPromise(deleteStoredModel(filePath));
        }

        case "getTranscribeStatus":
          return Effect.runPromise(getTranscribeStatus());

        case "ensureWhisperBinary":
          assertNotUpdating(controller);
          return runCancellableDownload("whisper", (signal) =>
            Effect.runPromise(
              ensureWhisperBinary((progress) => {
                sendEvent("whisperSetupProgress", progress);
              }, signal),
            ),
          );

        case "uninstallWhisperBinary":
          assertNoActiveJobs();
          return Effect.runPromise(uninstallWhisperBinary());

        case "downloadWhisperModel": {
          assertNotUpdating(controller);
          const { modelId } = params as { modelId: WhisperModelId };
          return runCancellableDownload("whisper", (signal) =>
            Effect.runPromise(
              downloadWhisperModel(
                modelId,
                (progress) => {
                  sendEvent("whisperSetupProgress", progress);
                },
                signal,
              ),
            ),
          );
        }

        case "deleteWhisperModel": {
          assertNoActiveJobs();
          const { modelId } = params as { modelId: WhisperModelId };
          return Effect.runPromise(deleteWhisperModel(modelId));
        }

        case "ensureFuseAlignBinary":
          assertNotUpdating(controller);
          return runCancellableDownload("aligner", (signal) =>
            Effect.runPromise(
              ensureFuseAlignBinary((progress) => {
                sendEvent("whisperSetupProgress", progress);
              }, signal),
            ),
          );

        case "downloadAlignerModel":
          assertNotUpdating(controller);
          return runCancellableDownload("aligner", (signal) =>
            Effect.runPromise(
              downloadAlignerModel((progress) => {
                sendEvent("whisperSetupProgress", progress);
              }, signal),
            ),
          );

        case "deleteAlignerModel":
          assertNoActiveJobs();
          return Effect.runPromise(deleteAlignerModel());

        case "startBatchTranscribe": {
          assertNotUpdating(controller);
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
            reportBatchStop(jobId, exit.cause);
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
          assertNotUpdating(controller);
          return runCancellableDownload("separation", (signal) =>
            Effect.runPromise(
              ensureBsRoformerBinary((progress) => {
                sendEvent("separationSetupProgress", progress);
              }, signal),
            ),
          );

        case "uninstallBsRoformerBinary":
          assertNoActiveJobs();
          return Effect.runPromise(uninstallBsRoformerBinary());

        case "downloadSeparationModel": {
          assertNotUpdating(controller);
          const { modelId } = params as { modelId: SeparationModelId };
          return runCancellableDownload("separation", (signal) =>
            Effect.runPromise(
              downloadSeparationModel(
                modelId,
                (progress) => {
                  sendEvent("separationSetupProgress", progress);
                },
                signal,
              ),
            ),
          );
        }

        case "deleteSeparationModel": {
          assertNoActiveJobs();
          const { modelId } = params as { modelId: SeparationModelId };
          return Effect.runPromise(deleteSeparationModel(modelId));
        }

        case "startBatchSeparation": {
          assertNotUpdating(controller);
          const options = params as BatchSeparateOptions;
          const jobId = randomUUID();
          const workerPath = join(__dirname, "separate-worker.js");
          const worker = utilityProcess.fork(workerPath, [], {
            serviceName: "PostKit Stem Separator",
          });
          const { promise: exitPromise, resolve: resolveExit } = Promise.withResolvers<void>();
          const entry: SeparationWorkerEntry = {
            worker,
            finished: false,
            cancelling: false,
            exitPromise,
          };
          activeSeparationWorkers.set(jobId, entry);

          const finishStopped = (error?: string) => {
            if (entry.finished) return;
            entry.finished = true;
            sendEvent("batchStopped", { jobId, error });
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
                sendEvent("separateBatchComplete", { jobId, ...msg.result });
                break;
              case "batchError":
                finishStopped(msg.cancelled ? undefined : msg.message);
                break;
            }
          });

          worker.on("exit", (code) => {
            if (entry.killTimer) {
              clearTimeout(entry.killTimer);
              entry.killTimer = undefined;
            }
            activeSeparationWorkers.delete(jobId);
            if (!entry.finished) {
              if (entry.cancelling) {
                finishStopped();
              } else {
                finishStopped(
                  code === 0
                    ? "Separation worker exited unexpectedly"
                    : `Separation worker exited with code ${code}`,
                );
              }
            }
            resolveExit();
          });

          worker.postMessage({ type: "start", options });
          return { jobId };
        }

        case "cancelSeparation": {
          const { jobId } = (params ?? {}) as { jobId?: string };
          if (!jobId) return { cancelled: false };
          const entry = activeSeparationWorkers.get(jobId);
          if (!entry) return cancelJobById(jobId);
          if (entry.finished) return { cancelled: false };
          requestSeparationCancel(entry);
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
    if (process.platform !== "darwin") {
      cancelAllActiveJobs();
    }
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

  void app.whenReady().then(async () => {
    electronApp.setAppUserModelId("com.postkit.app");
    // Utility processes inherit the same absolute path as the main process.
    process.env["POSTKIT_RENAME_DIR"] = app.isPackaged
      ? join(process.resourcesPath, "bin")
      : resolve(app.getAppPath(), "../../packages/media/out/rename/bin");
    const pendingOutputs = join(app.getPath("userData"), "pending-outputs");
    process.env["POSTKIT_PENDING_OUTPUTS"] = pendingOutputs;
    void cleanupAbandonedOutputs(pendingOutputs);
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
      hasActiveJobs,
      onStateChange: (nextState) => {
        sendEvent("appUpdateState", nextState);
      },
    });
    const controller = updaterController;

    // Restore saved custom FFmpeg path before registering IPC / opening the window
    // so the renderer never races against toolchain.json loading.
    await applySavedToolchainConfig().catch(() => {});

    const premiere = new PremiereBridge({
      configPath: join(app.getPath("userData"), "premiere.json"),
      onStatus: (status) => sendEvent("premiereStatus", status),
      workflows: {
        panel: () => workflows.panel(),
        start: (id, projectId, sequenceId, selectionFingerprint) =>
          workflows.startSaved(id, projectId, sequenceId, selectionFingerprint),
      },
      onHandoff: (handoff) => {
        if (!mainWindow || mainWindow.isDestroyed()) createWindow();
        const window = mainWindow!;
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
        const deliver = () => sendEvent("premiereHandoff", handoff);
        if (window.webContents.isLoadingMainFrame())
          window.webContents.once("did-finish-load", deliver);
        else deliver();
      },
    });
    workflows = new Workflows({
      config: join(app.getPath("userData"), "workflows.json"),
      defaultOutput: join(app.getPath("downloads"), "PostKit"),
      premiere,
      render: renderInWorker,
      publish: (run) => sendEvent("workflowRun", run),
      updating: () => ["downloading", "installing"].includes(controller.currentState().phase),
    });
    registerIpcHandlers(controller, premiere);
    app.once("before-quit", () => premiere.close());

    // Pre-warm toolchain status and remove any stale legacy per-app copy once ready.
    void Effect.runPromise(getToolchainStatus())
      .then((status) => {
        if (status.ready) {
          return Effect.runPromise(
            cleanupLegacyManagedBinDir({
              ffmpegPath: status.ffmpegPath,
              ffprobePath: status.ffprobePath,
            }),
          );
        }
        return undefined;
      })
      .catch(() => {});

    createWindow();
    void premiere.restore();

    void controller.checkForUpdate().catch(() => {});
    updateCheckTimer = setInterval(() => {
      if (!hasActiveJobs() && controller.currentState().phase === "idle") {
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

  let isQuitting = false;
  app.on("before-quit", (event) => {
    cancelAllActiveJobs();
    // Allow workers to stop FFmpeg and release scratch directories gracefully.
    if (!isQuitting && (workflows?.busy || activeSeparationWorkers.size > 0)) {
      event.preventDefault();
      isQuitting = true;
      void Promise.allSettled([
        workflows?.busy ? workflows.stop() : Promise.resolve(),
        stopAllSeparationWorkers(),
      ]).then(() => app.quit());
      return;
    }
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

  process.on("SIGINT", () => app.quit());
  process.on("SIGTERM", () => app.quit());
}
