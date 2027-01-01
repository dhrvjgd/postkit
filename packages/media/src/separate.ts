import { randomUUID } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readdir, rename, rm, stat, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";

import { Effect, Exit } from "effect";

import {
  createDownloadAbortError,
  downloadToFile,
  extractRuntimeArchive,
  hasExpectedFileSize,
  isDownloadAbortError,
} from "./download.js";
import { ConversionError, type ToolchainError } from "./errors.js";
import { type PublishedOutput, publishOutputGroup, rollbackPublishedOutputs } from "./output.js";
import { probeMedia } from "./probe.js";
import { readStreamToString, runProcess, spawnProcess, which } from "./process.js";
import { DOWNLOAD_CANCELLED_MESSAGE } from "./rpc.js";
import { ToolchainService } from "./toolchain.js";
import { detectHostVulkanGpu, detectMetalBackend } from "./transcribe.js";
import type {
  AudioOutputFormat,
  BatchSeparateOptions,
  BatchSeparateResult,
  InstallProgress,
  SeparateBatchItemResult,
  SeparateOptions,
  SeparateProgress,
  SeparateResult,
  SeparationArchitecture,
  SeparationDeviceId,
  SeparationDeviceOption,
  SeparationModelId,
  SeparationModelInfo,
  SeparationStemId,
  ToolchainSource,
  VocalSeparatorStatus,
} from "./types.js";

const SAMPLE_RATE = 44100;
const BSROFORMER_RELEASE_TAG = "v0.1.0";
const BSROFORMER_RELEASE_BASE = `https://github.com/chenmozhijin/BSRoformer.cpp/releases/download/${BSROFORMER_RELEASE_TAG}`;

interface BsRoformerArchiveSpec {
  readonly url: string;
  readonly archiveName: string;
  readonly expectedSize: number;
}

const BSROFORMER_BIN_MANIFEST: Record<string, BsRoformerArchiveSpec> = {
  "linux-x64": {
    url: `${BSROFORMER_RELEASE_BASE}/BSRoformer-linux-vulkan.tar.xz`,
    archiveName: "BSRoformer-linux-vulkan.tar.xz",
    expectedSize: 5900692,
  },
  "linux-arm64": {
    url: `${BSROFORMER_RELEASE_BASE}/BSRoformer-linux-arm64-cpu.tar.xz`,
    archiveName: "BSRoformer-linux-arm64-cpu.tar.xz",
    expectedSize: 583476,
  },
  "win32-x64": {
    url: `${BSROFORMER_RELEASE_BASE}/BSRoformer-windows-vulkan.zip`,
    archiveName: "BSRoformer-windows-vulkan.zip",
    expectedSize: 22779026,
  },
  "darwin-arm64": {
    url: `${BSROFORMER_RELEASE_BASE}/BSRoformer-macos-arm64.tar.xz`,
    archiveName: "BSRoformer-macos-arm64.tar.xz",
    expectedSize: 636996,
  },
  "darwin-x64": {
    url: `${BSROFORMER_RELEASE_BASE}/BSRoformer-macos-x64.tar.xz`,
    archiveName: "BSRoformer-macos-x64.tar.xz",
    expectedSize: 780976,
  },
};

export interface SeparationModelSpec {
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
  readonly ggufStemOrder: readonly SeparationStemId[];
}

export const SEPARATION_MODELS: readonly SeparationModelSpec[] = [
  {
    id: "bs-roformer-anvuew",
    label: "BS-RoFormer Anvuew (2 stems)",
    description:
      "Best choice for pulling crisp, clean vocals (with a matching instrumental track) from songs or dialogue.",
    bestFor: "Clean isolated vocals",
    architecture: "bs-roformer-gguf",
    stemCount: 2,
    modelOutputStems: 1,
    stems: ["vocals", "instrumental"],
    stemsLabel: "Vocals, Instrumental",
    sampleRateLabel: "44.1 kHz stereo",
    fileName: "BSRoformer-anvuew-Q8_0.gguf",
    sizeBytes: 55663712,
    url: "https://huggingface.co/chenmozhijin/BSRoformer-GGUF/resolve/main/anvuew/BS-RoFormer/BSRoformer-anvuew-Q8_0.gguf",
    ggufStemOrder: ["vocals"],
  },
  {
    id: "melband-roformer-deux",
    label: "Mel-Band RoFormer Deux (2 stems)",
    description:
      "Best for backing tracks and music beds with fewer dropouts and artifacts. Also outputs vocals. Non-commercial use only.",
    bestFor: "Clean instrumentals & music beds",
    architecture: "mel-band-roformer-gguf",
    stemCount: 2,
    modelOutputStems: 2,
    stems: ["vocals", "instrumental"],
    stemsLabel: "Vocals, Instrumental",
    sampleRateLabel: "44.1 kHz stereo",
    fileName: "becruily_deux-Q8_0.gguf",
    sizeBytes: 237604448,
    url: "https://huggingface.co/chenmozhijin/BSRoformer-GGUF/resolve/main/becruily/mel-band-roformer-deux/becruily_deux-Q8_0.gguf",
    ggufStemOrder: ["vocals", "instrumental"],
  },
  {
    id: "bs-roformer-sw-6stem",
    label: "BS-RoFormer-SW (6 stems)",
    description:
      "Splits a mix into six separate tracks: vocals, drums, bass, guitar, piano, and other.",
    bestFor: "Individual instruments (6 stems)",
    architecture: "bs-roformer-sw-6stem-gguf",
    stemCount: 6,
    modelOutputStems: 6,
    stems: ["vocals", "drums", "bass", "guitar", "piano", "other"],
    stemsLabel: "Vocals, Drums, Bass, Guitar, Piano, Other",
    sampleRateLabel: "44.1 kHz stereo",
    fileName: "BS-RoFormer-SW-6stem-q8_0.gguf",
    sizeBytes: 188130912,
    url: "https://huggingface.co/FractalSurfer/BS-RoFormer-SW-6stem/resolve/main/gguf/BS-RoFormer-SW-6stem-q8_0.gguf",
    ggufStemOrder: ["bass", "drums", "other", "vocals", "guitar", "piano"],
  },
];

export function resolveSeparationModelsDir(): string {
  const override = process.env["POSTKIT_SEPARATION_MODELS_DIR"]?.trim();
  if (override) return override;

  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"] || join(homedir(), "AppData", "Local");
    return join(localAppData, "postkit", "models", "uvr");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "postkit", "models", "uvr");
  }
  const xdgData = process.env["XDG_DATA_HOME"] || join(homedir(), ".local", "share");
  return join(xdgData, "postkit", "models", "uvr");
}

export function resolveBsRoformerRuntimeDir(): string {
  return join(dirname(resolveSeparationModelsDir()), "bsroformer");
}

function bsRoformerBinaryName(): string {
  return process.platform === "win32" ? "bs_roformer-cli.exe" : "bs_roformer-cli";
}

function bsRoformerPlatformKey(): string {
  return `${process.platform}-${process.arch}`;
}

function buildBsRoformerEnv(binaryPath: string, forceCpu = false): NodeJS.ProcessEnv {
  const dir = dirname(binaryPath);
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (process.platform === "linux") {
    env["LD_LIBRARY_PATH"] = env["LD_LIBRARY_PATH"] ? `${dir}:${env["LD_LIBRARY_PATH"]}` : dir;
  } else if (process.platform === "darwin") {
    env["DYLD_LIBRARY_PATH"] = env["DYLD_LIBRARY_PATH"]
      ? `${dir}:${env["DYLD_LIBRARY_PATH"]}`
      : dir;
  }
  if (forceCpu) {
    env["BSR_FORCE_CPU"] = "1";
  } else {
    delete env["BSR_FORCE_CPU"];
  }
  return env;
}

async function isRunnableBsRoformer(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    const result = await runProcess(filePath, ["--help"], {
      env: buildBsRoformerEnv(filePath),
      timeoutMs: 3000,
    });
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

async function findFileRecursive(dir: string, targetName: string): Promise<string | null> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isFile() && entry.name === targetName) return fullPath;
    if (entry.isDirectory()) {
      const nested = await findFileRecursive(fullPath, targetName);
      if (nested) return nested;
    }
  }
  return null;
}

async function ensureLinuxSonameSymlinks(dir: string): Promise<void> {
  if (process.platform !== "linux") return;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  const existing = new Set(entries);
  for (const name of entries) {
    const match = /^(lib[^/]+\.so\.\d+)\.\d+(?:\.\d+)*$/.exec(name);
    if (!match) continue;
    const soname = match[1]!;
    if (existing.has(soname)) continue;
    await symlink(name, join(dir, soname)).catch(() => {});
    existing.add(soname);
  }
}

async function resolveBsRoformerBinaryWithSource(): Promise<{
  binaryPath: string;
  source: ToolchainSource;
} | null> {
  const envPath = process.env["POSTKIT_BSROFORMER_PATH"]?.trim();
  if (envPath && (await isRunnableBsRoformer(envPath))) {
    return { binaryPath: envPath, source: "env" };
  }

  const managedCandidate = await findFileRecursive(
    resolveBsRoformerRuntimeDir(),
    bsRoformerBinaryName(),
  );
  if (managedCandidate && (await isRunnableBsRoformer(managedCandidate))) {
    return { binaryPath: managedCandidate, source: "managed" };
  }

  const sysPath = which("bs_roformer-cli");
  if (sysPath && (await isRunnableBsRoformer(sysPath))) {
    return { binaryPath: sysPath, source: "path" };
  }

  return null;
}

async function resolveBsRoformerBinary(): Promise<string | null> {
  return (await resolveBsRoformerBinaryWithSource())?.binaryPath ?? null;
}

async function detectBsRoformerBackends(binaryPath: string | null): Promise<{
  hasCuda: boolean;
  hasVulkan: boolean;
  hasMetal: boolean;
}> {
  if (!binaryPath) {
    return { hasCuda: false, hasVulkan: false, hasMetal: false };
  }
  let files: string[];
  try {
    files = await readdir(dirname(binaryPath));
  } catch {
    files = [];
  }
  const lower = new Set(files.map((f) => f.toLowerCase()));
  const hasCuda =
    lower.has("ggml-cuda.dll") ||
    [...lower].some((f) => f.startsWith("libggml-cuda.") || f.startsWith("cublas64_"));
  const hasVulkanLib =
    lower.has("ggml-vulkan.dll") || [...lower].some((f) => f.startsWith("libggml-vulkan."));
  const hasVulkan = hasVulkanLib && (await detectHostVulkanGpu());
  const hasMetal = await detectMetalBackend(binaryPath, lower);
  return { hasCuda, hasVulkan, hasMetal };
}

function formatProviderShortLabel(provider: string): string {
  switch (provider) {
    case "cuda":
      return "CUDA";
    case "vulkan":
      return "Vulkan";
    case "metal":
      return "Metal";
    default:
      return "CPU";
  }
}

function buildDeviceOptions(
  binaryPath: string | null,
  detected: { hasCuda: boolean; hasVulkan: boolean; hasMetal: boolean },
): {
  devices: SeparationDeviceOption[];
  executionProviders: string[];
  defaultDevice: SeparationDeviceId;
} {
  const bestGpu = detected.hasCuda
    ? "cuda"
    : detected.hasMetal
      ? "metal"
      : detected.hasVulkan
        ? "vulkan"
        : null;
  const bestLabel = bestGpu ? "GPU" : "CPU";
  const missingReason = !binaryPath ? "Set up first" : "Not available (CPU only)";

  const executionProviders: string[] = [];
  if (detected.hasCuda) executionProviders.push("cuda");
  if (detected.hasVulkan) executionProviders.push("vulkan");
  if (detected.hasMetal) executionProviders.push("metal");
  executionProviders.push("cpu");

  const devices: SeparationDeviceOption[] = [
    {
      id: "auto",
      label: `Auto (${bestLabel})`,
      shortLabel: `Auto · ${bestLabel}`,
      kind: "auto",
      available: true,
    },
    {
      id: "gpu",
      label: "GPU",
      shortLabel: "GPU",
      kind: "gpu",
      available: Boolean(bestGpu),
      reason: bestGpu ? undefined : missingReason,
    },
    {
      id: "cpu",
      label: "CPU",
      shortLabel: "CPU",
      kind: "cpu",
      available: true,
    },
  ];

  return {
    devices,
    executionProviders,
    defaultDevice: "auto",
  };
}

export function buildBsRoformerArgs(params: {
  modelPath: string;
  inputWavPath: string;
  outputWavPath: string;
  chunkSize?: number;
  overlap?: number;
}): string[] {
  const args = [params.modelPath, params.inputWavPath, params.outputWavPath];
  if (params.chunkSize && params.chunkSize > 0) {
    args.push("--chunk-size", String(params.chunkSize));
  }
  if (params.overlap && params.overlap >= 1) {
    args.push("--overlap", String(params.overlap));
  }
  return args;
}

export function parseBsRoformerProgress(line: string): number | null {
  const match = /\]\s*(\d{1,3})\s*%/.exec(line);
  if (!match?.[1]) return null;
  return Math.min(100, Math.max(0, Number(match[1])));
}

export function resolveBsRoformerStemPath(
  outputWavPath: string,
  stemIndex: number,
  numStems: number,
): string {
  if (numStems <= 1) return outputWavPath;
  const dot = outputWavPath.lastIndexOf(".");
  if (dot >= 0) {
    return `${outputWavPath.slice(0, dot)}_stem_${stemIndex}${outputWavPath.slice(dot)}`;
  }
  return `${outputWavPath}_stem_${stemIndex}`;
}

export function subtractStereoTracks(
  mixL: Float32Array,
  mixR: Float32Array,
  vocL: Float32Array,
  vocR: Float32Array,
): { L: Float32Array; R: Float32Array } {
  const len = Math.min(mixL.length, mixR.length, vocL.length, vocR.length);
  const L = new Float32Array(len);
  const R = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    L[i] = mixL[i]! - vocL[i]!;
    R[i] = mixR[i]! - vocR[i]!;
  }
  return { L, R };
}

async function listSeparationModels(): Promise<SeparationModelInfo[]> {
  const modelsDir = resolveSeparationModelsDir();
  return Promise.all(
    SEPARATION_MODELS.map(async (spec) => {
      const filePath = join(modelsDir, spec.fileName);
      const installed = await hasExpectedFileSize(filePath, spec.sizeBytes);
      return { ...spec, installed, filePath };
    }),
  );
}

/**
 * Reports BSRoformer.cpp binary availability, detected GPU/CPU backends, and installed models.
 */
export const getVocalSeparatorStatus = (): Effect.Effect<VocalSeparatorStatus> =>
  Effect.promise(async () => {
    const modelsDir = resolveSeparationModelsDir();
    const bsRoformerAutoInstallSupported = Boolean(
      BSROFORMER_BIN_MANIFEST[bsRoformerPlatformKey()],
    );
    const [bsRoformerBin, models] = await Promise.all([
      resolveBsRoformerBinaryWithSource(),
      listSeparationModels(),
    ]);
    const bsRoformerBinaryPath = bsRoformerBin?.binaryPath ?? null;
    const detected = await detectBsRoformerBackends(bsRoformerBinaryPath);
    const { devices, executionProviders, defaultDevice } = buildDeviceOptions(
      bsRoformerBinaryPath,
      detected,
    );
    const anyModelInstalled = models.some((m) => m.installed);

    return {
      ready: Boolean(bsRoformerBinaryPath) && anyModelInstalled,
      bsRoformerBinaryReady: Boolean(bsRoformerBinaryPath),
      bsRoformerBinarySource: bsRoformerBin?.source,
      bsRoformerBinaryPath: bsRoformerBinaryPath ?? undefined,
      bsRoformerAutoInstallSupported,
      executionProviders,
      devices,
      defaultDevice,
      modelsDir,
      models,
      error:
        !bsRoformerBinaryPath && !bsRoformerAutoInstallSupported
          ? "Automatic BSRoformer.cpp downloads are unavailable on this platform. Set POSTKIT_BSROFORMER_PATH."
          : undefined,
    };
  });

/**
 * Downloads and extracts the prebuilt `BSRoformer.cpp` CLI runtime (with Linux `.so.0` symlinks).
 */
export const ensureBsRoformerBinary = (
  onProgress?: (progress: InstallProgress) => void,
  signal?: AbortSignal,
): Effect.Effect<VocalSeparatorStatus, ConversionError> =>
  Effect.gen(function* () {
    if (signal?.aborted) return yield* new ConversionError({ message: DOWNLOAD_CANCELLED_MESSAGE });
    const existing = yield* Effect.promise(() => resolveBsRoformerBinary());
    if (existing) {
      return yield* getVocalSeparatorStatus();
    }

    const spec = BSROFORMER_BIN_MANIFEST[bsRoformerPlatformKey()];
    if (!spec) {
      return yield* new ConversionError({
        message:
          "Automatic BSRoformer.cpp setup is not available on this platform. Set POSTKIT_BSROFORMER_PATH.",
      });
    }

    yield* Effect.tryPromise({
      try: async () => {
        if (signal?.aborted) throw createDownloadAbortError();
        const tempDir = await mkdtemp(join(tmpdir(), "postkit-bsroformer-"));
        const archivePath = join(tempDir, spec.archiveName);
        const extractDir = join(tempDir, "extracted");
        const runtimeDir = resolveBsRoformerRuntimeDir();
        try {
          await mkdir(extractDir, { recursive: true });
          await downloadToFile(
            spec.url,
            archivePath,
            "BSRoformer.cpp",
            spec.expectedSize,
            onProgress,
            signal,
          );
          if (signal?.aborted) throw createDownloadAbortError();
          onProgress?.({ stage: "extracting", message: "Extracting BSRoformer.cpp runtime..." });
          await extractRuntimeArchive(archivePath, extractDir, signal);
          if (signal?.aborted) throw createDownloadAbortError();

          const found = await findFileRecursive(extractDir, bsRoformerBinaryName());
          if (!found) {
            throw new Error(`Archive did not contain ${bsRoformerBinaryName()}`);
          }
          const sourceDir = dirname(found);
          const runtimeParent = dirname(runtimeDir);
          await mkdir(runtimeParent, { recursive: true });
          const stagingDir = join(runtimeParent, `.bsroformer.staging-${randomUUID()}`);
          try {
            await cp(sourceDir, stagingDir, { recursive: true, verbatimSymlinks: true });
            await ensureLinuxSonameSymlinks(stagingDir);
            if (process.platform !== "win32") {
              await chmod(join(stagingDir, bsRoformerBinaryName()), 0o755).catch(() => {});
            }
            if (!(await isRunnableBsRoformer(join(stagingDir, bsRoformerBinaryName())))) {
              throw new Error(`Extracted ${bsRoformerBinaryName()} failed verification`);
            }
            if (signal?.aborted) throw createDownloadAbortError();
            await rm(runtimeDir, { recursive: true, force: true });
            await rename(stagingDir, runtimeDir);
          } catch (err) {
            await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
            throw err;
          }

          onProgress?.({ stage: "ready", message: "BSRoformer.cpp is ready", percent: 100 });
        } finally {
          await rm(tempDir, { recursive: true, force: true }).catch(() => {});
        }
      },
      catch: (cause) =>
        new ConversionError({
          message:
            signal?.aborted || isDownloadAbortError(cause)
              ? DOWNLOAD_CANCELLED_MESSAGE
              : cause instanceof Error
                ? cause.message
                : "Failed setting up BSRoformer.cpp",
          cause,
        }),
    });

    return yield* getVocalSeparatorStatus();
  });

/**
 * Downloads a curated GGUF separation model into PostKit's managed model directory.
 */
export const downloadSeparationModel = (
  modelId: SeparationModelId,
  onProgress?: (progress: InstallProgress) => void,
  signal?: AbortSignal,
): Effect.Effect<VocalSeparatorStatus, ConversionError> =>
  Effect.gen(function* () {
    if (signal?.aborted) return yield* new ConversionError({ message: DOWNLOAD_CANCELLED_MESSAGE });
    const spec = SEPARATION_MODELS.find((m) => m.id === modelId);
    if (!spec) {
      return yield* new ConversionError({ message: `Unknown separation model: ${modelId}` });
    }

    const existingBin = yield* Effect.promise(() => resolveBsRoformerBinary());
    if (!existingBin) {
      yield* ensureBsRoformerBinary(onProgress, signal);
    }

    if (signal?.aborted) {
      return yield* new ConversionError({ message: DOWNLOAD_CANCELLED_MESSAGE });
    }

    const destPath = join(resolveSeparationModelsDir(), spec.fileName);
    const exists = yield* Effect.promise(() => hasExpectedFileSize(destPath, spec.sizeBytes));
    if (exists) {
      return yield* getVocalSeparatorStatus();
    }

    yield* Effect.tryPromise({
      try: async () => {
        await downloadToFile(spec.url, destPath, spec.label, spec.sizeBytes, onProgress, signal);
        if (spec.id === "bs-roformer-sw-6stem") {
          await rm(join(resolveSeparationModelsDir(), "bs_roformer_sw_6stem_fp16.onnx"), {
            force: true,
          }).catch(() => {});
        }
        onProgress?.({ stage: "ready", message: `${spec.label} ready`, percent: 100 });
      },
      catch: (cause) =>
        new ConversionError({
          message:
            signal?.aborted || isDownloadAbortError(cause)
              ? DOWNLOAD_CANCELLED_MESSAGE
              : cause instanceof Error
                ? cause.message
                : `Failed downloading model ${spec.label}`,
          cause,
        }),
    });

    return yield* getVocalSeparatorStatus();
  });

/**
 * Deletes a downloaded GGUF separation model from PostKit's managed model directory.
 */
export const deleteSeparationModel = (
  modelId: SeparationModelId,
): Effect.Effect<VocalSeparatorStatus, ConversionError> =>
  Effect.gen(function* () {
    const spec = SEPARATION_MODELS.find((m) => m.id === modelId);
    if (!spec) {
      return yield* new ConversionError({ message: `Unknown separation model: ${modelId}` });
    }

    const destPath = join(resolveSeparationModelsDir(), spec.fileName);
    yield* Effect.tryPromise({
      try: () => rm(destPath, { force: true }),
      catch: (cause) =>
        new ConversionError({
          message: cause instanceof Error ? cause.message : `Failed deleting model ${spec.label}`,
          cause,
        }),
    });

    return yield* getVocalSeparatorStatus();
  });

/**
 * Removes the managed `BSRoformer.cpp` runtime once all separation models have been deleted.
 */
export const uninstallBsRoformerBinary = (): Effect.Effect<VocalSeparatorStatus, ConversionError> =>
  Effect.gen(function* () {
    const models = yield* Effect.promise(() => listSeparationModels());
    const installedCount = models.filter((m) => m.installed).length;
    if (installedCount > 0) {
      return yield* new ConversionError({
        message:
          installedCount === 1
            ? "Delete the downloaded Stem Separator model first before uninstalling BSRoformer.cpp."
            : `Delete the ${installedCount} downloaded Stem Separator models first before uninstalling BSRoformer.cpp.`,
      });
    }

    const runtimeDir = resolveBsRoformerRuntimeDir();
    yield* Effect.tryPromise({
      try: () => rm(runtimeDir, { recursive: true, force: true }),
      catch: (cause) =>
        new ConversionError({
          message: cause instanceof Error ? cause.message : "Failed uninstalling BSRoformer.cpp",
          cause,
        }),
    });

    return yield* getVocalSeparatorStatus();
  });

// --- Lossless IEEE-float32 stereo WAV helpers ---

export function parseWavFloat32Stereo(buffer: Buffer): {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
} {
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Invalid WAV header");
  }
  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = SAMPLE_RATE;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (chunkId === "fmt ") {
      if (chunkSize < 16 || body + 16 > buffer.length) {
        throw new Error("Truncated WAV fmt chunk");
      }
      audioFormat = buffer.readUInt16LE(body);
      channels = buffer.readUInt16LE(body + 2);
      sampleRate = buffer.readUInt32LE(body + 4);
      bitsPerSample = buffer.readUInt16LE(body + 14);
    } else if (chunkId === "data") {
      dataStart = body;
      dataSize = Math.min(chunkSize, buffer.length - body);
      break;
    }
    offset = body + chunkSize + (chunkSize % 2);
  }

  if (dataStart < 0 || channels < 1) {
    throw new Error("WAV file missing audio data chunk");
  }

  if (audioFormat === 3 && bitsPerSample === 32) {
    const frames = Math.floor(dataSize / (channels * 4));
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    const byteStart = buffer.byteOffset + dataStart;
    const floatCount = frames * channels;
    let floats: Float32Array;
    if (byteStart % 4 === 0) {
      floats = new Float32Array(buffer.buffer, byteStart, floatCount);
    } else {
      const copy = new Uint8Array(floatCount * 4);
      copy.set(buffer.subarray(dataStart, dataStart + floatCount * 4));
      floats = new Float32Array(copy.buffer);
    }
    if (channels >= 2) {
      for (let i = 0, j = 0; i < frames; i++, j += channels) {
        left[i] = floats[j]!;
        right[i] = floats[j + 1]!;
      }
    } else {
      left.set(floats);
      right.set(floats);
    }
    return { left, right, sampleRate };
  }

  if (audioFormat === 1 && bitsPerSample === 16) {
    const frames = Math.floor(dataSize / (channels * 2));
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    const inv = 1 / 32768;
    for (let i = 0; i < frames; i++) {
      const base = dataStart + i * channels * 2;
      const l = buffer.readInt16LE(base) * inv;
      const r = channels >= 2 ? buffer.readInt16LE(base + 2) * inv : l;
      left[i] = l;
      right[i] = r;
    }
    return { left, right, sampleRate };
  }

  throw new Error(`Unsupported WAV format (format=${audioFormat}, bits=${bitsPerSample})`);
}

export function encodeWavFloat32Stereo(
  left: Float32Array,
  right: Float32Array,
  sampleRate = SAMPLE_RATE,
): Buffer {
  const frames = Math.min(left.length, right.length);
  const dataBytes = frames * 2 * 4;
  const buf = Buffer.allocUnsafe(44 + dataBytes);

  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20); // IEEE float
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2 * 4, 28);
  buf.writeUInt16LE(8, 32);
  buf.writeUInt16LE(32, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);

  const dataByteOffset = buf.byteOffset + 44;
  if (dataByteOffset % 4 === 0) {
    const out = new Float32Array(buf.buffer, dataByteOffset, frames * 2);
    for (let i = 0, j = 0; i < frames; i++, j += 2) {
      out[j] = left[i]!;
      out[j + 1] = right[i]!;
    }
  } else {
    let pos = 44;
    for (let i = 0; i < frames; i++) {
      buf.writeFloatLE(left[i]!, pos);
      buf.writeFloatLE(right[i]!, pos + 4);
      pos += 8;
    }
  }
  return buf;
}

// --- FFmpeg helper argument builders ---

export function buildExtractStereoWavArgs(inputPath: string, tempWavPath: string): string[] {
  return [
    "-y",
    "-hide_banner",
    "-nostdin",
    "-i",
    inputPath,
    "-map",
    "0:a:0",
    "-vn",
    "-sn",
    "-dn",
    "-ar",
    String(SAMPLE_RATE),
    "-ac",
    "2",
    "-c:a",
    "pcm_f32le",
    tempWavPath,
  ];
}

export function buildEncodeAudioArgs(
  inputWavPath: string,
  outputPath: string,
  format: AudioOutputFormat,
  wavBitDepth: 16 | 24 | 32 = 16,
): string[] {
  const codecArgs =
    format === "flac"
      ? ["-c:a", "flac"]
      : format === "mp3"
        ? ["-c:a", "libmp3lame", "-q:a", "0"]
        : wavBitDepth === 32
          ? ["-c:a", "pcm_f32le", "-rf64", "auto"]
          : wavBitDepth === 24
            ? ["-c:a", "pcm_s24le", "-rf64", "auto"]
            : ["-c:a", "pcm_s16le"];
  return ["-y", "-hide_banner", "-nostdin", "-i", inputWavPath, ...codecArgs, outputPath];
}

export function buildRemuxInstrumentalArgs(
  inputVideoPath: string,
  instrumentalWavPath: string,
  outputVideoPath: string,
): string[] {
  return [
    "-y",
    "-hide_banner",
    "-nostdin",
    "-i",
    inputVideoPath,
    "-i",
    instrumentalWavPath,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "256k",
    "-shortest",
    outputVideoPath,
  ];
}

export function buildRemuxDualTrackArgs(
  inputVideoPath: string,
  vocalsWavPath: string,
  instrumentalWavPath: string,
  outputVideoPath: string,
): string[] {
  return [
    "-y",
    "-hide_banner",
    "-nostdin",
    "-i",
    inputVideoPath,
    "-i",
    vocalsWavPath,
    "-i",
    instrumentalWavPath,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-map",
    "2:a:0",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "256k",
    "-metadata:s:a:0",
    "title=Vocals",
    "-metadata:s:a:1",
    "title=Instrumental",
    "-shortest",
    outputVideoPath,
  ];
}

async function runFfmpegSimple(
  ffmpegPath: string,
  args: string[],
  signal?: AbortSignal,
): Promise<void> {
  const proc = spawnProcess(ffmpegPath, args, { stdout: "ignore", stderr: "pipe", signal });
  const [stderr, exitCode] = await Promise.all([readStreamToString(proc.stderr), proc.exited]);
  if (exitCode !== 0) {
    throw new Error(
      stderr.trim().split(/\r?\n/).slice(-5).join("\n") || `FFmpeg failed (exit ${exitCode})`,
    );
  }
}

export function resolveRequestedStems(
  spec: Pick<SeparationModelSpec, "stems">,
  options: Pick<SeparateOptions, "mode" | "selectedStems">,
): SeparationStemId[] {
  const allowed = new Set<SeparationStemId>(spec.stems);
  if (options.selectedStems && options.selectedStems.length > 0) {
    const filtered = [...new Set(options.selectedStems)].filter((s) => allowed.has(s));
    if (filtered.length > 0) return filtered;
  }
  if (options.mode === "vocals" && allowed.has("vocals")) return ["vocals"];
  if (options.mode === "instrumental") {
    return allowed.has("instrumental")
      ? ["instrumental"]
      : spec.stems.filter((s) => s !== "vocals");
  }
  return [...spec.stems];
}

/**
 * Separates audio stems using `BSRoformer.cpp` (native GGML CLI with GPU/CPU backends).
 */
export const separateMedia = (
  options: SeparateOptions,
  onProgress?: (progress: SeparateProgress) => void,
): Effect.Effect<SeparateResult, ConversionError | ToolchainError, ToolchainService> =>
  Effect.scoped(
    Effect.gen(function* () {
      const startedAt = Date.now();
      const spec = SEPARATION_MODELS.find((m) => m.id === options.modelId);
      if (!spec) {
        return yield* new ConversionError({
          message: `Unknown separation model: ${options.modelId}`,
        });
      }

      const bsrBinary = yield* Effect.promise(() => resolveBsRoformerBinary());
      if (!bsrBinary) {
        return yield* new ConversionError({
          message: "BSRoformer.cpp runtime is not installed yet. Set it up in Stem Separator.",
        });
      }

      const modelPath = join(resolveSeparationModelsDir(), spec.fileName);
      const hasModel = yield* Effect.promise(() => hasExpectedFileSize(modelPath, spec.sizeBytes));
      if (!hasModel) {
        return yield* new ConversionError({
          message: `Separation model "${spec.label}" is not downloaded yet.`,
        });
      }

      const media = yield* probeMedia(options.inputPath).pipe(
        Effect.mapError((err) => new ConversionError({ message: err.message, cause: err })),
      );
      if (!media.hasAudio) {
        return yield* new ConversionError({
          message: `${media.fileName} does not contain an audio track.`,
        });
      }

      const baseName = basename(options.inputPath, extname(options.inputPath));
      const requestedStems = resolveRequestedStems(spec, options);
      const needsVideoRemux =
        media.mediaKind === "video" &&
        Boolean(options.remuxVideoDualTrack || options.remuxVideoInstrumental);
      const needsDerivedInstrumental =
        spec.modelOutputStems === 1 &&
        spec.stems.includes("instrumental") &&
        (requestedStems.includes("instrumental") || needsVideoRemux);

      const normalizePath = (p: string) =>
        process.platform === "win32" || process.platform === "darwin"
          ? resolve(p).toLowerCase()
          : resolve(p);
      const normInput = normalizePath(options.inputPath);
      const remuxExt = extname(options.inputPath).toLowerCase() === ".mov" ? ".mov" : ".mkv";
      const remuxSuffix = options.remuxVideoDualTrack ? "_stems" : "_instrumental";
      const plannedRemuxPath = needsVideoRemux
        ? join(options.outputDir, `${baseName}${remuxSuffix}${remuxExt}`)
        : null;

      for (const stem of requestedStems) {
        const stemOutPath = join(options.outputDir, `${baseName}_${stem}.${options.outputFormat}`);
        if (normalizePath(stemOutPath) === normInput) {
          return yield* new ConversionError({
            message: "Output path cannot be the same as the input file.",
          });
        }
      }
      if (plannedRemuxPath && normalizePath(plannedRemuxPath) === normInput) {
        return yield* new ConversionError({
          message: "Output path cannot be the same as the input file.",
        });
      }

      const toolchain = yield* ToolchainService;
      const { ffmpegPath } = yield* toolchain.ensure();

      const tempDir = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => mkdtemp(join(tmpdir(), "postkit-separate-")),
          catch: (cause) =>
            new ConversionError({ message: "Cannot create temp directory for separation", cause }),
        }),
        (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true }).catch(() => {})),
      );

      const mixWavPath = join(tempDir, "mix.wav");

      onProgress?.({ stage: "decoding", percent: 5, message: "Decoding stereo audio..." });
      yield* Effect.tryPromise({
        try: (signal) =>
          runFfmpegSimple(
            ffmpegPath,
            buildExtractStereoWavArgs(options.inputPath, mixWavPath),
            signal,
          ),
        catch: (cause) =>
          new ConversionError({
            message: cause instanceof Error ? cause.message : "Failed decoding audio with FFmpeg",
            cause,
          }),
      });

      const detected = yield* Effect.promise(() => detectBsRoformerBackends(bsrBinary));
      const requestedDevice = options.device ?? "auto";
      const bestGpu = detected.hasCuda
        ? "cuda"
        : detected.hasMetal
          ? "metal"
          : detected.hasVulkan
            ? "vulkan"
            : null;

      let provider: string;
      let forceCpu: boolean;
      let deviceWarning: string | undefined;
      if (requestedDevice === "cpu") {
        provider = "cpu";
        forceCpu = true;
      } else if (requestedDevice === "auto") {
        provider = bestGpu ?? "cpu";
        forceCpu = bestGpu === null;
      } else {
        if (!bestGpu) {
          return yield* new ConversionError({
            message: "GPU acceleration isn't available yet. Switch Device to Auto or CPU.",
          });
        }
        provider = bestGpu;
        forceCpu = false;
      }

      const cliOutPath = join(tempDir, "bsr_out.wav");
      const bsrArgs = buildBsRoformerArgs({
        modelPath,
        inputWavPath: mixWavPath,
        outputWavPath: cliOutPath,
      });

      const runBsRoformerAttempt = (attemptForceCpu: boolean, providerLabel: string) =>
        Effect.scoped(
          Effect.gen(function* () {
            onProgress?.({
              stage: "loading-model",
              percent: 10,
              message: `Loading ${spec.label} (${formatProviderShortLabel(providerLabel)})...`,
            });

            const bsrProc = yield* Effect.acquireRelease(
              Effect.try({
                try: () =>
                  spawnProcess(bsrBinary, bsrArgs, {
                    stdout: "pipe",
                    stderr: "pipe",
                    env: buildBsRoformerEnv(bsrBinary, attemptForceCpu),
                  }),
                catch: (cause) =>
                  new ConversionError({ message: "Failed starting bs_roformer-cli", cause }),
              }),
              (child) =>
                Effect.promise(async () => {
                  if (child.exitCode() === null) {
                    if (process.platform === "win32") child.kill();
                    else child.kill("SIGKILL");
                    await child.exited.catch(() => {});
                  }
                }),
            );

            let wasInterrupted = false;
            const logLines: string[] = [];
            const handleBsrLine = (line: string) => {
              const trimmed = line.trim();
              if (trimmed) {
                logLines.push(trimmed);
                if (logLines.length > 40) logLines.shift();
              }
              const pct = parseBsRoformerProgress(line);
              if (pct !== null) {
                const mapped = Math.round((15 + (pct / 100) * 72) * 10) / 10;
                onProgress?.({
                  stage: "separating",
                  percent: mapped,
                  message: `Separating (${pct}%, ${formatProviderShortLabel(providerLabel)})...`,
                });
              }
            };

            const watchBsrStdout = async (stream: NodeJS.ReadableStream | null) => {
              if (!stream) return;
              const decoder = new TextDecoder();
              let buffer = "";
              for await (const chunk of stream as AsyncIterable<Buffer>) {
                buffer += decoder.decode(chunk, { stream: true });
                const parts = buffer.split(/[\r\n]+/);
                buffer = parts.pop() ?? "";
                for (const line of parts) {
                  handleBsrLine(line);
                }
              }
              buffer += decoder.decode();
              if (buffer.trim()) {
                handleBsrLine(buffer);
              }
            };

            const [, stderrText, exitCode] = yield* Effect.tryPromise({
              try: (signal) => {
                const onAbort = () => {
                  wasInterrupted = true;
                  if (bsrProc.exitCode() === null) {
                    if (process.platform === "win32") bsrProc.kill();
                    else bsrProc.kill("SIGKILL");
                  }
                };
                if (signal.aborted) onAbort();
                else signal.addEventListener("abort", onAbort, { once: true });

                return Promise.all([
                  watchBsrStdout(bsrProc.stdout),
                  readStreamToString(bsrProc.stderr),
                  bsrProc.exited,
                ]).finally(() => {
                  signal.removeEventListener("abort", onAbort);
                });
              },
              catch: (cause) =>
                new ConversionError({ message: "Error running bs_roformer-cli", cause }),
            });

            return { wasInterrupted, stderrText, logLines, exitCode: exitCode ?? 1 };
          }),
        );

      let attempt = yield* runBsRoformerAttempt(forceCpu, provider);
      if (attempt.wasInterrupted) {
        return yield* Effect.interrupt;
      }

      if (attempt.exitCode !== 0 && requestedDevice === "auto" && !forceCpu) {
        provider = "cpu";
        deviceWarning = "GPU acceleration failed; fell back to CPU.";
        attempt = yield* runBsRoformerAttempt(true, provider);
        if (attempt.wasInterrupted) {
          return yield* Effect.interrupt;
        }
      }

      if (attempt.exitCode !== 0) {
        const tail = [
          ...attempt.stderrText.trim().split(/\r?\n/).filter(Boolean),
          ...attempt.logLines,
        ]
          .slice(-6)
          .join("\n");
        return yield* new ConversionError({
          message: tail || `bs_roformer-cli exited with code ${attempt.exitCode}`,
        });
      }

      // Keep the native WAVs on disk. Reading every track into JS and deinterleaving
      // them can consume several times the size of a long recording.
      const rawStems = new Map<SeparationStemId, string>();
      for (const [index, stem] of spec.ggufStemOrder.entries()) {
        rawStems.set(stem, resolveBsRoformerStemPath(cliOutPath, index, spec.modelOutputStems));
      }

      onProgress?.({ stage: "encoding", percent: 90, message: "Encoding stems..." });

      if (needsDerivedInstrumental || (needsVideoRemux && !rawStems.has("instrumental"))) {
        // Anvuew emits vocals alone. For the six-track model, combine every backing
        // track at unity gain, including stems the user didn't request separately.
        const sources = needsDerivedInstrumental
          ? [mixWavPath, rawStems.get("vocals")!]
          : spec.ggufStemOrder
              .filter((stem) => stem !== "vocals")
              .map((stem) => rawStems.get(stem)!);
        const filter = needsDerivedInstrumental
          ? "[1:a]volume=-1[neg];[0:a][neg]amix=inputs=2:duration=shortest:normalize=0"
          : `amix=inputs=${sources.length}:duration=longest:normalize=0`;
        const backing = join(tempDir, "instrumental_mix.wav");
        yield* Effect.tryPromise({
          try: (signal) =>
            runFfmpegSimple(
              ffmpegPath,
              [
                "-y",
                "-hide_banner",
                "-nostdin",
                ...sources.flatMap((path) => ["-i", path]),
                "-filter_complex",
                filter,
                "-c:a",
                "pcm_f32le",
                "-rf64",
                "auto",
                backing,
              ],
              signal,
            ),
          catch: (cause) =>
            new ConversionError({
              message: cause instanceof Error ? cause.message : "Failed mixing the instrumental.",
              cause,
            }),
        });
        rawStems.set("instrumental", backing);
      }

      yield* Effect.tryPromise({
        try: () => mkdir(options.outputDir, { recursive: true }),
        catch: (cause) =>
          new ConversionError({
            message: `Cannot create output directory: ${options.outputDir}`,
            cause,
          }),
      });

      const receipts: PublishedOutput[] = [];
      let pendingWrite:
        | Promise<{
            stemPaths: Partial<Record<SeparationStemId, string>>;
            remuxedVideoPath: string | null;
          }>
        | undefined;
      yield* Effect.addFinalizer((exit) =>
        Effect.promise(async () => {
          await pendingWrite?.catch(() => {});
          if (Exit.isFailure(exit)) await rollbackPublishedOutputs(receipts);
        }),
      );
      const { stemPaths, remuxedVideoPath } = yield* Effect.tryPromise({
        try: (signal) => {
          pendingWrite = (async () => {
            const stagingDir = await mkdtemp(join(options.outputDir, ".postkit-separation-"));
            const staged: { source: string; output: string; stem?: SeparationStemId }[] = [];
            try {
              for (const stem of requestedStems) {
                signal.throwIfAborted();
                const inputWav = rawStems.get(stem);
                if (!inputWav) throw new Error(`Missing ${stem} stem.`);
                const outPath = join(
                  options.outputDir,
                  `${baseName}_${stem}.${options.outputFormat}`,
                );
                const tempOutPath = join(stagingDir, `${stem}.${options.outputFormat}`);
                await runFfmpegSimple(
                  ffmpegPath,
                  buildEncodeAudioArgs(
                    inputWav,
                    tempOutPath,
                    options.outputFormat,
                    options.wavBitDepth,
                  ),
                  signal,
                );
                staged.push({ source: tempOutPath, output: outPath, stem });
              }
              if (needsVideoRemux && plannedRemuxPath) {
                signal.throwIfAborted();
                onProgress?.({
                  stage: "remuxing",
                  percent: 96,
                  message: "Remuxing video tracks...",
                });
                const instrumental = rawStems.get("instrumental")!;
                const tempRemuxPath = join(stagingDir, `remux${remuxExt}`);
                const remuxArgs = options.remuxVideoDualTrack
                  ? buildRemuxDualTrackArgs(
                      options.inputPath,
                      rawStems.get("vocals")!,
                      instrumental,
                      tempRemuxPath,
                    )
                  : buildRemuxInstrumentalArgs(options.inputPath, instrumental, tempRemuxPath);
                await runFfmpegSimple(ffmpegPath, remuxArgs, signal);
                staged.push({ source: tempRemuxPath, output: plannedRemuxPath });
              }
              const paths = await publishOutputGroup(staged, signal, receipts);
              const stemPaths: Partial<Record<SeparationStemId, string>> = {};
              let remuxedVideoPath: string | null = null;
              staged.forEach((entry, index) => {
                if (entry.stem) stemPaths[entry.stem] = paths[index]!;
                else remuxedVideoPath = paths[index]!;
              });
              return { stemPaths, remuxedVideoPath };
            } finally {
              await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
            }
          })();
          return pendingWrite;
        },
        catch: (cause) =>
          new ConversionError({
            message: cause instanceof Error ? cause.message : "Failed writing separation outputs",
            cause,
          }),
      });
      const vocalsPath = stemPaths.vocals ?? null;
      const instrumentalPath = stemPaths.instrumental ?? null;

      return {
        inputPath: options.inputPath,
        vocalsPath,
        instrumentalPath,
        stemPaths,
        remuxedVideoPath,
        durationMs: Date.now() - startedAt,
        modelId: options.modelId,
        executionProvider: provider,
        ...(deviceWarning ? { deviceWarning } : {}),
      };
    }),
  );

export interface BatchSeparateCallbacks {
  readonly onItemStart?: (itemId: string) => void;
  readonly onItemProgress?: (itemId: string, progress: SeparateProgress) => void;
  readonly onItemComplete?: (itemId: string, result: SeparateResult) => void;
  readonly onItemError?: (itemId: string, message: string) => void;
}

/**
 * Separates multiple audio/video files sequentially.
 */
export const separateBatchMedia = (
  options: BatchSeparateOptions,
  callbacks: BatchSeparateCallbacks = {},
): Effect.Effect<BatchSeparateResult, ToolchainError, ToolchainService> =>
  Effect.gen(function* () {
    const startedAt = Date.now();
    const results = yield* Effect.forEach(
      options.items,
      (item) => {
        callbacks.onItemStart?.(item.id);
        return separateMedia(item, (progress) => {
          callbacks.onItemProgress?.(item.id, progress);
        }).pipe(
          Effect.result,
          Effect.map((outcome): SeparateBatchItemResult => {
            if (outcome._tag === "Success") {
              callbacks.onItemComplete?.(item.id, outcome.success);
              return { id: item.id, status: "completed", result: outcome.success };
            }
            const message = outcome.failure.message;
            callbacks.onItemError?.(item.id, message);
            return { id: item.id, status: "failed", message };
          }),
        );
      },
      { concurrency: 1 },
    );

    const completedCount = results.filter((r) => r.status === "completed").length;
    return {
      results,
      completedCount,
      failedCount: results.length - completedCount,
      durationMs: Date.now() - startedAt,
    };
  });
