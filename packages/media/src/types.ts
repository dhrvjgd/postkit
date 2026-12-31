export type ToolId =
  "workflows" | "hdr-to-sdr" | "vocal-separator" | "transcribe" | "audio-cleanup";

export type MediaKind = "video" | "audio";

export type OutputFormat = "mp4" | "mkv" | "mov";

export type VideoCodec = "h264" | "h265" | "prores";

export type ToneMapAlgorithm =
  "natural" | "bt.2446a" | "spline" | "hable" | "bt.2390" | "mobius" | "reinhard";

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
  mediaKind?: MediaKind;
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

// --- Transcription (whisper.cpp, audio-only extraction) ---

export type WhisperModelId = "large-v3-turbo-q5_0" | "hindi2hinglish-apex-q8_0";

export interface WhisperLanguageInfo {
  readonly code: string;
  readonly name: string;
}

export interface WhisperModelInfo {
  readonly id: WhisperModelId;
  readonly label: string;
  readonly description: string;
  readonly languages: "multilingual" | "english" | "hinglish";
  readonly languagesLabel: string;
  readonly supportedLanguages: readonly WhisperLanguageInfo[];
  readonly supportsTranslation: boolean;
  readonly forcedLanguage?: string;
  readonly accuracy: string;
  readonly speed: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly url: string;
  readonly installed: boolean;
  readonly filePath: string;
}

export type TranscriptOutputFormat = "srt" | "vtt" | "txt" | "json";

export type CaptionMode = "standard" | "short" | "word";

export interface TranscriptWord {
  readonly word: string;
  readonly startMs: number;
  readonly endMs: number;
}

export type TranscribeDeviceId = "auto" | "gpu" | "cpu";

export interface TranscribeDeviceOption {
  readonly id: TranscribeDeviceId;
  readonly label: string;
  readonly shortLabel: string;
  readonly kind: "auto" | "gpu" | "cpu";
  readonly available: boolean;
  readonly reason?: string;
}

export interface TranscriptSegment {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export interface AlignerModelInfo {
  readonly id: "fusealign-v2-q8_0";
  readonly label: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly url: string;
  readonly installed: boolean;
  readonly filePath: string;
  readonly binaryReady: boolean;
  readonly binaryPath?: string;
  readonly buildToolsAvailable: boolean;
}

export interface TranscribeStatus {
  readonly ready: boolean;
  readonly binaryReady: boolean;
  readonly binarySource?: ToolchainSource;
  readonly binaryPath?: string;
  readonly autoInstallSupported: boolean;
  readonly devices: TranscribeDeviceOption[];
  readonly defaultDevice: TranscribeDeviceId;
  readonly managedDir: string;
  readonly modelsDir: string;
  readonly models: WhisperModelInfo[];
  readonly aligner?: AlignerModelInfo;
  readonly error?: string;
}

export interface TranscribeOptions {
  readonly inputPath: string;
  readonly outputDir: string;
  readonly modelId: WhisperModelId;
  readonly language: string;
  readonly formats: readonly TranscriptOutputFormat[];
  readonly translateToEnglish?: boolean;
  readonly device?: TranscribeDeviceId;
  readonly captionMode?: CaptionMode;
  readonly tightWordSync?: boolean;
  readonly gapless?: boolean;
}

export interface TranscribeProgress {
  readonly stage: "extracting-audio" | "transcribing" | "aligning" | "writing";
  readonly percent: number;
  readonly message: string;
}

export interface TranscribeResult {
  readonly inputPath: string;
  readonly outputPaths: Partial<Record<TranscriptOutputFormat, string>>;
  readonly segments: TranscriptSegment[];
  readonly words?: TranscriptWord[];
  readonly captionMode?: CaptionMode;
  readonly text: string;
  readonly language: string;
  readonly durationMs: number;
  readonly modelId: WhisperModelId;
  readonly executionProvider: string;
  readonly deviceWarning?: string;
}

export interface ParsedTranscriptFile {
  readonly filePath: string;
  readonly fileName: string;
  readonly format: TranscriptOutputFormat;
  readonly segments: TranscriptSegment[];
  readonly words?: TranscriptWord[];
  readonly captionMode?: CaptionMode;
  readonly text: string;
  readonly language?: string;
}

export interface TranscribeBatchItemInput extends TranscribeOptions {
  readonly id: string;
}

export interface BatchTranscribeOptions {
  readonly items: readonly TranscribeBatchItemInput[];
}

export type TranscribeBatchItemResult =
  | {
      readonly id: string;
      readonly status: "completed";
      readonly result: TranscribeResult;
    }
  | {
      readonly id: string;
      readonly status: "failed";
      readonly message: string;
    };

export interface BatchTranscribeResult {
  readonly results: TranscribeBatchItemResult[];
  readonly completedCount: number;
  readonly failedCount: number;
  readonly durationMs: number;
}

// --- Vocal Separator (BSRoformer.cpp GGUF) ---

export type SeparationModelId =
  "bs-roformer-anvuew" | "melband-roformer-deux" | "bs-roformer-sw-6stem";

export type SeparationStemId =
  "vocals" | "instrumental" | "drums" | "bass" | "guitar" | "piano" | "other";

export type SeparationArchitecture =
  "bs-roformer-gguf" | "mel-band-roformer-gguf" | "bs-roformer-sw-6stem-gguf";

export interface SeparationModelInfo {
  readonly id: SeparationModelId;
  readonly label: string;
  readonly description: string;
  readonly bestFor: string;
  readonly architecture: SeparationArchitecture;
  readonly stemCount: 2 | 6;
  readonly modelOutputStems: number;
  readonly stems: readonly SeparationStemId[];
  readonly stemsLabel: string;
  readonly sampleRateLabel: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly url: string;
  readonly installed: boolean;
  readonly filePath: string;
}

export type SeparationMode = "both" | "vocals" | "instrumental";

export type AudioOutputFormat = "wav" | "flac" | "mp3";

export type SeparationDeviceId = "auto" | "gpu" | "cpu";

export interface SeparationDeviceOption {
  readonly id: SeparationDeviceId;
  readonly label: string;
  readonly shortLabel: string;
  readonly kind: "auto" | "gpu" | "cpu";
  readonly available: boolean;
  readonly reason?: string;
}

export interface VocalSeparatorStatus {
  readonly ready: boolean;
  readonly bsRoformerBinaryReady: boolean;
  readonly bsRoformerBinarySource?: ToolchainSource;
  readonly bsRoformerBinaryPath?: string;
  readonly bsRoformerAutoInstallSupported: boolean;
  readonly executionProviders: string[];
  readonly devices: SeparationDeviceOption[];
  readonly defaultDevice: SeparationDeviceId;
  readonly modelsDir: string;
  readonly models: SeparationModelInfo[];
  readonly error?: string;
}

export interface SeparateOptions {
  readonly inputPath: string;
  readonly outputDir: string;
  readonly modelId: SeparationModelId;
  readonly mode: SeparationMode;
  readonly selectedStems?: readonly SeparationStemId[];
  readonly outputFormat: AudioOutputFormat;
  readonly wavBitDepth?: 16 | 24 | 32;
  readonly device?: SeparationDeviceId;
  readonly remuxVideoInstrumental?: boolean;
  readonly remuxVideoDualTrack?: boolean;
}

export interface SeparateProgress {
  readonly stage: "decoding" | "loading-model" | "separating" | "encoding" | "remuxing";
  readonly percent: number;
  readonly message: string;
  readonly chunk?: number;
}

export interface SeparateResult {
  readonly inputPath: string;
  readonly vocalsPath: string | null;
  readonly instrumentalPath: string | null;
  readonly stemPaths?: Partial<Record<SeparationStemId, string>>;
  readonly remuxedVideoPath: string | null;
  readonly durationMs: number;
  readonly modelId: SeparationModelId;
  readonly executionProvider: string;
  readonly deviceWarning?: string;
}

export interface SeparateBatchItemInput extends SeparateOptions {
  readonly id: string;
}

export interface BatchSeparateOptions {
  readonly items: readonly SeparateBatchItemInput[];
}

export type SeparateBatchItemResult =
  | {
      readonly id: string;
      readonly status: "completed";
      readonly result: SeparateResult;
    }
  | {
      readonly id: string;
      readonly status: "failed";
      readonly message: string;
    };

export interface BatchSeparateResult {
  readonly results: SeparateBatchItemResult[];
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

// --- Audio Cleanup (DeepFilterNet3 & Sidon v0.1 q8_0 via CrispASR) ---

export type CleanupModelId = "deepfilternet3" | "sidon-v0.1-q8_0";

export type CleanupDeviceId = "auto" | "gpu" | "cpu";

export interface CleanupDeviceOption {
  readonly id: CleanupDeviceId;
  readonly label: string;
  readonly shortLabel: string;
  readonly kind: "auto" | "gpu" | "cpu";
  readonly available: boolean;
  readonly reason?: string;
}

export interface CleanupModelInfo {
  readonly id: CleanupModelId;
  readonly label: string;
  readonly description: string;
  readonly bestFor: string;
  readonly runtimeLabel: string;
  readonly sampleRateLabel: string;
  readonly cpuOnly: boolean;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly url: string;
  readonly installed: boolean;
  readonly filePath: string;
}

export interface AudioCleanupStatus {
  readonly ready: boolean;
  readonly crispAsrBinaryReady: boolean;
  readonly crispAsrBinarySource?: ToolchainSource;
  readonly crispAsrBinaryPath?: string;
  readonly autoInstallSupported: boolean;
  readonly devices: CleanupDeviceOption[];
  readonly defaultDevice: CleanupDeviceId;
  readonly modelsDir: string;
  readonly models: CleanupModelInfo[];
  readonly error?: string;
}

export interface CleanupOptions {
  readonly inputPath: string;
  readonly outputDir: string;
  readonly modelId: CleanupModelId;
  readonly outputFormat: AudioOutputFormat;
  readonly device?: CleanupDeviceId;
  readonly attenuationDb?: number;
}

export interface CleanupProgress {
  readonly stage: "decoding" | "cleaning" | "encoding";
  readonly percent: number;
  readonly message: string;
}

export interface CleanupResult {
  readonly inputPath: string;
  readonly outputPath: string;
  readonly durationMs: number;
  readonly modelId: CleanupModelId;
  readonly executionProvider: string;
  readonly deviceWarning?: string;
}

export interface CleanupBatchItemInput extends CleanupOptions {
  readonly id: string;
}

export interface BatchCleanupOptions {
  readonly items: readonly CleanupBatchItemInput[];
}

export type CleanupBatchItemResult =
  | {
      readonly id: string;
      readonly status: "completed";
      readonly result: CleanupResult;
    }
  | {
      readonly id: string;
      readonly status: "failed";
      readonly message: string;
    };

export interface BatchCleanupResult {
  readonly results: CleanupBatchItemResult[];
  readonly completedCount: number;
  readonly failedCount: number;
  readonly durationMs: number;
}

// --- Storage (downloaded models & managed runtimes) ---

export type StorageOwner = "transcribe" | "aligner" | "vocal-separator" | "audio-cleanup" | "other";

export interface StoredModelEntry {
  readonly filePath: string;
  readonly fileName: string;
  readonly label: string;
  readonly owner: StorageOwner;
  readonly ownerLabel: string;
  readonly sizeBytes: number;
  readonly known: boolean;
  readonly isDirectory: boolean;
}

export interface StorageRuntimeEntry {
  readonly id: "whisper" | "bsroformer" | "crispasr" | "fusealign";
  readonly title: string;
  readonly subtitle: string;
  readonly installed: boolean;
  readonly source?: ToolchainSource;
  readonly binaryPath?: string;
  readonly sizeBytes: number;
  readonly modelCount: number;
  readonly removable: boolean;
}

export interface StorageStatus {
  readonly models: StoredModelEntry[];
  readonly runtimes: StorageRuntimeEntry[];
  readonly totalModelBytes: number;
  readonly totalRuntimeBytes: number;
  readonly totalBytes: number;
}
