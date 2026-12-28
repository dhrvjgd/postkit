import type {
  AppUpdateState,
  BatchConvertOptions,
  BatchConvertResult,
  BatchSeparateOptions,
  BatchSeparateResult,
  BatchTranscribeOptions,
  BatchTranscribeResult,
  ConvertProgress,
  ConvertResult,
  InstallProgress,
  ParsedTranscriptFile,
  ProbeFileResult,
  SeparateProgress,
  SeparateResult,
  SeparationModelId,
  ToolchainStatus,
  ToolId,
  TranscribeProgress,
  TranscribeResult,
  TranscribeStatus,
  VocalSeparatorStatus,
  WhisperModelId,
} from "./types.js";

export type * from "./types.js";

export interface PremiereProject {
  id: string;
  name: string;
}

export type PremiereDestination = "root" | "current-bin";

export interface PremiereReleaseInfo {
  version: string | null;
  cached?: boolean;
  error?: string;
}

export interface PremiereStatus {
  pluginVersion?: string;
  supportsTimeline?: boolean;
  enabled: boolean;
  paired: boolean;
  connected: boolean;
  project: PremiereProject | null;
  error?: string;
}

export interface PremiereHandoff {
  id: string;
  tool: ToolId;
  project: PremiereProject;
  filePaths: string[];
}

export type PremiereOutput =
  | Pick<ConvertResult, "outputPath">
  | Pick<SeparateResult, "stemPaths" | "vocalsPath" | "instrumentalPath" | "remuxedVideoPath">
  | Pick<TranscribeResult, "outputPaths" | "segments">;

export interface PostkitRequestMap {
  getPremiereStatus: { params: undefined; response: PremiereStatus };
  setPremiereEnabled: { params: { enabled: boolean }; response: PremiereStatus };
  checkPremiereRelease: { params: { force: boolean }; response: PremiereReleaseInfo };
  openPremiereInstaller: { params: { version: string }; response: void };
  copyPremiereKey: { params: undefined; response: void };
  finishPremiereHandoff: {
    params: { id: string; count: number; error?: string };
    response: void;
  };
  sendToPremiere: {
    params: {
      projectId: string;
      output: PremiereOutput;
      destination: PremiereDestination;
      timeline?: boolean;
    };
    response: void;
  };
  getToolchainStatus: {
    params: undefined;
    response: ToolchainStatus;
  };
  ensureToolchain: {
    params: { targetDir?: string } | undefined;
    response: ToolchainStatus;
  };
  pickToolchainInstallDir: {
    params: { startingFolder?: string } | undefined;
    response: string | null;
  };
  pickExistingFfmpeg: {
    params: { startingFolder?: string } | undefined;
    response:
      | { readonly cancelled: true }
      | { readonly cancelled: false; readonly status: ToolchainStatus; readonly error?: string };
  };
  pickInputFiles: {
    params: undefined;
    response: ProbeFileResult[];
  };
  pickMediaFiles: {
    params: undefined;
    response: ProbeFileResult[];
  };
  pickTranscribeFiles: {
    params: undefined;
    response: { mediaResults: ProbeFileResult[]; transcriptPaths: string[] };
  };
  readTranscriptFile: {
    params: { filePath: string };
    response: ParsedTranscriptFile;
  };
  probeFiles: {
    params: { filePaths: string[] };
    response: ProbeFileResult[];
  };
  probeMediaFiles: {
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
  getTranscribeStatus: {
    params: undefined;
    response: TranscribeStatus;
  };
  ensureWhisperBinary: {
    params: undefined;
    response: TranscribeStatus;
  };
  uninstallWhisperBinary: {
    params: undefined;
    response: TranscribeStatus;
  };
  downloadWhisperModel: {
    params: { modelId: WhisperModelId };
    response: TranscribeStatus;
  };
  deleteWhisperModel: {
    params: { modelId: WhisperModelId };
    response: TranscribeStatus;
  };
  ensureFuseAlignBinary: {
    params: undefined;
    response: TranscribeStatus;
  };
  downloadAlignerModel: {
    params: undefined;
    response: TranscribeStatus;
  };
  deleteAlignerModel: {
    params: undefined;
    response: TranscribeStatus;
  };
  startBatchTranscribe: {
    params: BatchTranscribeOptions;
    response: { jobId: string };
  };
  cancelTranscribe: {
    params: { jobId: string };
    response: { cancelled: boolean };
  };
  getVocalSeparatorStatus: {
    params: undefined;
    response: VocalSeparatorStatus;
  };
  ensureBsRoformerBinary: {
    params: undefined;
    response: VocalSeparatorStatus;
  };
  uninstallBsRoformerBinary: {
    params: undefined;
    response: VocalSeparatorStatus;
  };
  downloadSeparationModel: {
    params: { modelId: SeparationModelId };
    response: VocalSeparatorStatus;
  };
  deleteSeparationModel: {
    params: { modelId: SeparationModelId };
    response: VocalSeparatorStatus;
  };
  startBatchSeparation: {
    params: BatchSeparateOptions;
    response: { jobId: string };
  };
  cancelSeparation: {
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
  premiereStatus: PremiereStatus;
  premiereHandoff: PremiereHandoff;
  toolchainProgress: InstallProgress;
  whisperSetupProgress: InstallProgress;
  separationSetupProgress: InstallProgress;
  appUpdateState: AppUpdateState;
  batchItemStart: { jobId: string; itemId: string };
  batchItemProgress: ConvertProgress & { jobId: string; itemId: string };
  batchItemComplete: ConvertResult & { jobId: string; itemId: string };
  batchItemError: { jobId: string; itemId: string; message: string };
  batchComplete: BatchConvertResult & { jobId: string };
  batchCancelled: { jobId: string; message: string };
  transcribeItemStart: { jobId: string; itemId: string };
  transcribeItemProgress: TranscribeProgress & { jobId: string; itemId: string };
  transcribeItemComplete: TranscribeResult & { jobId: string; itemId: string };
  transcribeItemError: { jobId: string; itemId: string; message: string };
  transcribeBatchComplete: BatchTranscribeResult & { jobId: string };
  transcribeBatchCancelled: { jobId: string; message: string };
  separateItemStart: { jobId: string; itemId: string };
  separateItemProgress: SeparateProgress & { jobId: string; itemId: string };
  separateItemComplete: SeparateResult & { jobId: string; itemId: string };
  separateItemError: { jobId: string; itemId: string; message: string };
  separateBatchComplete: BatchSeparateResult & { jobId: string };
  separateBatchCancelled: { jobId: string; message: string };
}

export type PostkitEventName = keyof PostkitEventMap;
export type PostkitEventPayload<K extends PostkitEventName> = PostkitEventMap[K];

export type DesktopPlatform = "macos" | "windows" | "linux";

export const POSTKIT_REQUEST_CHANNEL = "postkit:request";
export const POSTKIT_EVENT_CHANNEL = "postkit:event";
