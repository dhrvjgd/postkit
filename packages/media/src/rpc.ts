import type {
  AppUpdateState,
  BatchConvertOptions,
  BatchConvertResult,
  ConvertProgress,
  ConvertResult,
  InstallProgress,
  ProbeFileResult,
  ToolchainStatus,
} from "./types.js";

export type * from "./types.js";

export interface PostkitRequestMap {
  getToolchainStatus: {
    params: undefined;
    response: ToolchainStatus;
  };
  ensureToolchain: {
    params: undefined;
    response: ToolchainStatus;
  };
  pickInputFiles: {
    params: undefined;
    response: ProbeFileResult[];
  };
  probeFiles: {
    params: { filePaths: string[] };
    response: ProbeFileResult[];
  };
  pickOutputFolder: {
    params: { startingFolder?: string };
    response: string | null;
  };
  startBatchConversion: {
    params: BatchConvertOptions;
    response: { jobId: string };
  };
  cancelConversion: {
    params: { jobId: string };
    response: { cancelled: boolean };
  };
  revealFile: {
    params: { filePath: string };
    response: void;
  };
  openFile: {
    params: { filePath: string };
    response: boolean;
  };
  getUpdateState: {
    params: undefined;
    response: AppUpdateState;
  };
  checkForUpdate: {
    params: undefined;
    response: AppUpdateState;
  };
  downloadAndInstallUpdate: {
    params: undefined;
    response: AppUpdateState;
  };
}

export type PostkitRequestName = keyof PostkitRequestMap;
export type PostkitRequestParams<K extends PostkitRequestName> = PostkitRequestMap[K]["params"];
export type PostkitResponse<K extends PostkitRequestName> = PostkitRequestMap[K]["response"];

export interface PostkitEventMap {
  toolchainProgress: InstallProgress;
  appUpdateState: AppUpdateState;
  batchItemStart: { jobId: string; itemId: string };
  batchItemProgress: ConvertProgress & { jobId: string; itemId: string };
  batchItemComplete: ConvertResult & { jobId: string; itemId: string };
  batchItemError: { jobId: string; itemId: string; message: string };
  batchComplete: BatchConvertResult & { jobId: string };
  batchCancelled: { jobId: string; message: string };
}

export type PostkitEventName = keyof PostkitEventMap;
export type PostkitEventPayload<K extends PostkitEventName> = PostkitEventMap[K];

export type DesktopPlatform = "macos" | "windows" | "linux";

export const POSTKIT_REQUEST_CHANNEL = "postkit:request";
export const POSTKIT_EVENT_CHANNEL = "postkit:event";
