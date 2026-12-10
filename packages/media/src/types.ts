export type OutputFormat = "mp4" | "mkv" | "mov";

export type VideoCodec = "h264" | "h265" | "prores";

export type ToneMapAlgorithm =
  | "natural"
  | "bt.2446a"
  | "spline"
  | "hable"
  | "bt.2390"
  | "mobius"
  | "reinhard";

export type QualityPreset = "lossless" | "high" | "balanced" | "low";

export type HdrType = "pq" | "hlg" | "bt2020" | "sdr";

export type ConversionEngine = "libplacebo" | "zscale";

export type HardwareBackend = "nvenc" | "videotoolbox" | "qsv" | "vaapi" | "amf";

export type HardwareVendor = "NVIDIA" | "Intel" | "AMD" | "Apple" | "GPU";

export type EncoderPreference = "auto" | "gpu" | "cpu" | HardwareBackend;

export interface HardwareEncoderInfo {
  readonly vendor: HardwareVendor;
  readonly backend: HardwareBackend;
  readonly h264: string | null;
  readonly h265: string | null;
  readonly vaapiDevice?: string;
  readonly gpuName?: string | null;
}

export interface MediaInfo {
  filePath: string;
  fileName: string;
  fileSizeBytes: number;
  durationSeconds: number;
  width: number;
  height: number;
  fps: number | null;
  codecName: string;
  codecProfile: string | null;
  pixelFormat: string;
  bitDepth: number | null;
  videoBitrateBps: number | null;
  bitrateBps: number | null;
  containerFormat: string | null;
  colorSpace: string;
  colorTransfer: string;
  colorPrimaries: string;
  hdrType: HdrType;
  isHdr: boolean;
  hdrPeakNits: number | null;
  dolbyVisionProfile: number | null;
  hasAudio: boolean;
  audioCodec: string | null;
  audioChannels: number | null;
  audioSampleRate: number | null;
  device: string | null;
  software: string | null;
  capturedAt: string | null;
}

export type ProbeFileResult =
  | { readonly ok: true; readonly media: MediaInfo }
  | {
      readonly ok: false;
      readonly filePath: string;
      readonly fileName: string;
      readonly message: string;
    };

export type ToolchainSource = "env" | "managed" | "path";

export interface ToolchainPaths {
  ffmpegPath: string;
  ffprobePath: string;
  source: ToolchainSource;
}

export interface ToolchainStatus {
  ready: boolean;
  source?: ToolchainSource;
  ffmpegPath?: string;
  ffprobePath?: string;
  hasLibplacebo: boolean;
  hardwareEncoders: HardwareEncoderInfo[];
  gpuName: string | null;
  cpuName: string;
  managedBinDir: string;
  error?: string;
}

export type InstallStage =
  "checking" | "downloading" | "verifying" | "extracting" | "verifying-binaries" | "ready";

export interface InstallProgress {
  stage: InstallStage;
  message: string;
  percent?: number;
}

export interface ConvertOptions {
  inputPath: string;
  outputPath: string;
  format: OutputFormat;
  codec: VideoCodec;
  toneMap: ToneMapAlgorithm;
  quality: QualityPreset;
  encoderPreference?: EncoderPreference;
  preferLibplacebo?: boolean;
}

export interface ConvertProgress {
  percent: number;
  outTimeSeconds: number;
  durationSeconds: number;
  speed?: string;
  fps?: number;
  engine: ConversionEngine;
  videoEncoder: string;
}

export interface ConvertResult {
  outputPath: string;
  engineUsed: ConversionEngine;
  videoEncoder: string;
  durationMs: number;
}

export interface BatchItemInput extends ConvertOptions {
  readonly id: string;
}

export interface BatchConvertOptions {
  readonly items: readonly BatchItemInput[];
  readonly concurrency?: number;
}

export type BatchItemResult =
  | {
      readonly id: string;
      readonly status: "completed";
      readonly result: ConvertResult;
    }
  | {
      readonly id: string;
      readonly status: "failed";
      readonly message: string;
    };

export interface BatchConvertResult {
  readonly results: BatchItemResult[];
  readonly completedCount: number;
  readonly failedCount: number;
  readonly durationMs: number;
}

export type AppUpdatePhase =
  "idle" | "checking" | "available" | "downloading" | "installing" | "error";

export interface AppUpdateState {
  readonly configured: boolean;
  readonly currentVersion: string;
  readonly phase: AppUpdatePhase;
  readonly availableVersion?: string;
  readonly message?: string;
  readonly percent?: number;
  readonly bytesDownloaded?: number;
  readonly totalBytes?: number;
  readonly error?: string;
}
