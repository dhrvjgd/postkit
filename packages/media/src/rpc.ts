import type {
  AppUpdateState,
  AudioCleanupStatus,
  BatchCleanupOptions,
  BatchCleanupResult,
  BatchConvertOptions,
  BatchConvertResult,
  BatchSeparateOptions,
  BatchSeparateResult,
  BatchTranscribeOptions,
  BatchTranscribeResult,
  CleanupModelId,
  CleanupProgress,
  CleanupResult,
  ConvertProgress,
  ConvertResult,
  InstallProgress,
  ParsedTranscriptFile,
  ProbeFileResult,
  SeparateProgress,
  SeparateResult,
  SeparationModelId,
  StorageStatus,
  ToolchainStatus,
  ToolId,
  TranscribeProgress,
  TranscribeResult,
  TranscribeStatus,
  VocalSeparatorStatus,
  WhisperModelId,
} from "./types.js";
import type { Workflow, WorkflowRun, WorkflowStart } from "./workflow.js";

export type * from "./types.js";
export * from "./workflow.js";
export * from "./workflow-readiness.js";

export interface PremiereProject {
  id: string;
  name: string;
}

export type PremiereDestination = "root" | "current-bin";

export type DownloadTarget = "whisper" | "aligner" | "separation" | "cleanup";

export const DOWNLOAD_CANCELLED_MESSAGE = "Download cancelled";
export const PREMIERE_SELECTION_UPDATE =
  "Update the Premiere panel to v1.2.1 or later to export selected clips.";

export interface PremiereReleaseInfo {
  version: string | null;
  cached?: boolean;
  error?: string;
}

export interface PremiereStatus {
  pluginVersion?: string;
  supportsTimeline?: boolean;
  supportsWorkflows?: boolean;
  supportsSelectionFingerprint?: boolean;
  selectionFingerprint?: string;
  sequence?: { id: string; name: string } | null;
  enabled: boolean;
  paired: boolean;
  connected: boolean;
  project: PremiereProject | null;
  error?: string;
}

export interface PremiereHandoff {
  id: string;
  tool: Exclude<ToolId, "workflows">;
  project: PremiereProject;
  filePaths: string[];
}

export type PremiereOutput =
  | Pick<ConvertResult, "outputPath">
  | Pick<CleanupResult, "outputPath">
  | Pick<SeparateResult, "stemPaths" | "vocalsPath" | "instrumentalPath" | "remuxedVideoPath">
  | Pick<TranscribeResult, "outputPaths" | "segments">;

export interface PostkitRequestMap {
  getWorkflows: { params: undefined; response: { workflows: Workflow[]; run: WorkflowRun | null } };
  saveWorkflow: { params: Workflow; response: Workflow[] };
  deleteWorkflow: { params: { id: string }; response: Workflow[] };
  startWorkflow: { params: WorkflowStart; response: void };
  cancelWorkflow: { params: { id: string }; response: void };
  pickWavPreset: { params: undefined; response: string | null };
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
  getAudioCleanupStatus: {
    params: undefined;
    response: AudioCleanupStatus;
  };
  ensureCrispAsrBinary: {
    params: undefined;
    response: AudioCleanupStatus;
  };
  downloadCleanupModel: {
    params: { modelId: CleanupModelId };
    response: AudioCleanupStatus;
  };
  deleteCleanupModel: {
    params: { modelId: CleanupModelId };
    response: AudioCleanupStatus;
  };
  cancelDownload: {
    params: { target: DownloadTarget };
    response: { cancelled: boolean };
  };
  uninstallCrispAsrBinary: {
    params: undefined;
    response: AudioCleanupStatus;
  };
  startBatchCleanup: {
    params: BatchCleanupOptions;
    response: { jobId: string };
  };
  cancelCleanup: {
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
  getStorageStatus: {
    params: undefined;
    response: StorageStatus;
  };
  deleteStoredModel: {
    params: { filePath: string };
    response: StorageStatus;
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
  workflowRun: WorkflowRun;
  premiereStatus: PremiereStatus;
  premiereHandoff: PremiereHandoff;
  toolchainProgress: InstallProgress;
  whisperSetupProgress: InstallProgress;
  separationSetupProgress: InstallProgress;
  cleanupSetupProgress: InstallProgress;
  appUpdateState: AppUpdateState;
  batchItemStart: { jobId: string; itemId: string };
  batchItemProgress: ConvertProgress & { jobId: string; itemId: string };
  batchItemComplete: ConvertResult & { jobId: string; itemId: string };
  batchItemError: { jobId: string; itemId: string; message: string };
  batchComplete: BatchConvertResult & { jobId: string };
  /** All four tools share this event. An absent error means the user cancelled. */
  batchStopped: { jobId: string; error?: string };
  transcribeItemStart: { jobId: string; itemId: string };
  transcribeItemProgress: TranscribeProgress & { jobId: string; itemId: string };
  transcribeItemComplete: TranscribeResult & { jobId: string; itemId: string };
  transcribeItemError: { jobId: string; itemId: string; message: string };
  transcribeBatchComplete: BatchTranscribeResult & { jobId: string };
  separateItemStart: { jobId: string; itemId: string };
  separateItemProgress: SeparateProgress & { jobId: string; itemId: string };
  separateItemComplete: SeparateResult & { jobId: string; itemId: string };
  separateItemError: { jobId: string; itemId: string; message: string };
  separateBatchComplete: BatchSeparateResult & { jobId: string };
  cleanupItemStart: { jobId: string; itemId: string };
  cleanupItemProgress: CleanupProgress & { jobId: string; itemId: string };
  cleanupItemComplete: CleanupResult & { jobId: string; itemId: string };
  cleanupItemError: { jobId: string; itemId: string; message: string };
  cleanupBatchComplete: BatchCleanupResult & { jobId: string };
}

export type PostkitEventName = keyof PostkitEventMap;
export type PostkitEventPayload<K extends PostkitEventName> = PostkitEventMap[K];

export type DesktopPlatform = "macos" | "windows" | "linux";

export const POSTKIT_REQUEST_CHANNEL = "postkit:request";
export const POSTKIT_EVENT_CHANNEL = "postkit:event";
