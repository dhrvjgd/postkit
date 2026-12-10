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

export type PostkitRPCSchema = {
  bun: {
    requests: {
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
    };
    messages: {};
  };
  webview: {
    requests: {};
    messages: {
      toolchainProgress: InstallProgress;
      appUpdateState: AppUpdateState;
      batchItemStart: { jobId: string; itemId: string };
      batchItemProgress: ConvertProgress & { jobId: string; itemId: string };
      batchItemComplete: ConvertResult & { jobId: string; itemId: string };
      batchItemError: { jobId: string; itemId: string; message: string };
      batchComplete: BatchConvertResult & { jobId: string };
      batchCancelled: { jobId: string; message: string };
    };
  };
};
