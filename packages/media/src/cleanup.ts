import { randomUUID } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { cpus, homedir, tmpdir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";

import { Effect } from "effect";

import {
  createDownloadAbortError,
  downloadToFile,
  extractRuntimeArchive,
  hasExpectedFileSize,
  isDownloadAbortError,
} from "./download.js";
import { ConversionError, type ProbeError, type ToolchainError } from "./errors.js";
import { publishOutput } from "./output.js";
import { probeMedia } from "./probe.js";
import {
  readStreamToString,
  runProcess,
  runProcessExitCode,
  spawnProcess,
  which,
} from "./process.js";
import { DOWNLOAD_CANCELLED_MESSAGE } from "./rpc.js";
import { ToolchainService } from "./toolchain.js";
import { detectHostVulkanGpu, detectMetalBackend } from "./transcribe.js";
import type {
  AudioCleanupStatus,
  AudioOutputFormat,
  BatchCleanupOptions,
  BatchCleanupResult,
  CleanupBatchItemResult,
  CleanupDeviceId,
  CleanupDeviceOption,
  CleanupModelId,
  CleanupModelInfo,
  CleanupOptions,
  CleanupProgress,
  CleanupResult,
  InstallProgress,
  ToolchainSource,
} from "./types.js";

const DEEPFILTER_PLUS_RELEASE_TAG = "v1.0.2";
const DEEPFILTER_PLUS_RELEASE_BASE = `https://github.com/ismailivanov/DeepFilterNetPlus/releases/download/${DEEPFILTER_PLUS_RELEASE_TAG}`;
const DEEPFILTER_RELEASE_TAG = "v0.5.6";
const DEEPFILTER_RELEASE_BASE = `https://github.com/Rikorose/DeepFilterNet/releases/download/${DEEPFILTER_RELEASE_TAG}`;

const CRISPASR_RELEASE_TAG = "v0.8.61";
const CRISPASR_RELEASE_BASE = `https://github.com/CrispStrobe/CrispASR/releases/download/${CRISPASR_RELEASE_TAG}`;

const SIDON_FILE_NAME = "sidon-v0.1-q8_0.gguf";
const SIDON_SIZE_BYTES = 335386496;
const SIDON_URL = `https://huggingface.co/cstr/Sidon-GGUF/resolve/main/${SIDON_FILE_NAME}`;

interface BinaryAssetSpec {
  readonly url: string;
  readonly fileName: string;
  readonly expectedSize: number;
}

const DEEPFILTER_BIN_MANIFEST: Record<string, BinaryAssetSpec> = {
  "linux-x64": {
    url: `${DEEPFILTER_PLUS_RELEASE_BASE}/deep-filter-linux-x86_64`,
    fileName: "deep-filter-linux-x86_64",
    expectedSize: 25197216,
  },
  // DeepFilterNetPlus v1.0.2 does not publish a linux-arm64 binary.
  "linux-arm64": {
    url: `${DEEPFILTER_RELEASE_BASE}/deep-filter-0.5.6-aarch64-unknown-linux-gnu`,
    fileName: "deep-filter-0.5.6-aarch64-unknown-linux-gnu",
    expectedSize: 39238496,
  },
  "win32-x64": {
    url: `${DEEPFILTER_PLUS_RELEASE_BASE}/deep-filter-windows-x86_64.exe`,
    fileName: "deep-filter-windows-x86_64.exe",
    expectedSize: 23808512,
  },
  "darwin-arm64": {
    url: `${DEEPFILTER_PLUS_RELEASE_BASE}/deep-filter-macos-arm64`,
    fileName: "deep-filter-macos-arm64",
    expectedSize: 20083104,
  },
  "darwin-x64": {
    url: `${DEEPFILTER_PLUS_RELEASE_BASE}/deep-filter-macos-x86_64`,
    fileName: "deep-filter-macos-x86_64",
    expectedSize: 24117728,
  },
};

const CRISPASR_VULKAN_MANIFEST: Record<string, BinaryAssetSpec> = {
  "linux-x64": {
    url: `${CRISPASR_RELEASE_BASE}/crispasr-linux-x86_64-vulkan.tar.gz`,
    fileName: "crispasr-linux-x86_64-vulkan.tar.gz",
    expectedSize: 73376746,
  },
  "win32-x64": {
    url: `${CRISPASR_RELEASE_BASE}/crispasr-windows-x86_64-vulkan.zip`,
    fileName: "crispasr-windows-x86_64-vulkan.zip",
    expectedSize: 38348609,
  },
};

const CRISPASR_CPU_MANIFEST: Record<string, BinaryAssetSpec> = {
  "linux-x64": {
    url: `${CRISPASR_RELEASE_BASE}/crispasr-linux-x86_64.tar.gz`,
    fileName: "crispasr-linux-x86_64.tar.gz",
    expectedSize: 46010891,
  },
  "linux-arm64": {
    url: `${CRISPASR_RELEASE_BASE}/crispasr-linux-arm64.tar.gz`,
    fileName: "crispasr-linux-arm64.tar.gz",
    expectedSize: 30906736,
  },
  "win32-x64": {
    url: `${CRISPASR_RELEASE_BASE}/crispasr-windows-x86_64-cpu.zip`,
    fileName: "crispasr-windows-x86_64-cpu.zip",
    expectedSize: 10057571,
  },
  "darwin-arm64": {
    url: `${CRISPASR_RELEASE_BASE}/crispasr-macos-arm64.tar.gz`,
    fileName: "crispasr-macos-arm64.tar.gz",
    expectedSize: 19436865,
  },
  "darwin-x64": {
    url: `${CRISPASR_RELEASE_BASE}/crispasr-macos-x86_64.tar.gz`,
    fileName: "crispasr-macos-x86_64.tar.gz",
    expectedSize: 20039007,
  },
};

function platformKey(): string {
  return `${process.platform}-${process.arch}`;
}

export function deepFilterFileName(): string {
  return (
    DEEPFILTER_BIN_MANIFEST[platformKey()]?.fileName ??
    (process.platform === "win32" ? "deep-filter.exe" : "deep-filter")
  );
}

export interface CleanupModelSpec {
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
}

export function getCleanupModelSpecs(): CleanupModelSpec[] {
  const dfSpec = DEEPFILTER_BIN_MANIFEST[platformKey()];
  return [
    {
      id: "sidon-v0.1-q8_0",
      label: "Sidon v0.1 q8_0",
      description:
        "Multilingual speech restoration that removes heavy noise and reverb and rebuilds 48 kHz speech from 16 kHz audio.",
      bestFor: "Heavy noise, reverb & restoration",
      runtimeLabel: "CrispASR",
      sampleRateLabel: "16 kHz → 48 kHz mono",
      cpuOnly: false,
      fileName: SIDON_FILE_NAME,
      sizeBytes: SIDON_SIZE_BYTES,
      url: SIDON_URL,
    },
    {
      id: "deepfilternet3",
      label: "DeepFilterNet3",
      description:
        "Fast full-band speech noise suppression for fans, hum, keyboard clicks, and room noise. Runs on CPU with the model built in.",
      bestFor: "Fast everyday noise removal",
      runtimeLabel: "DeepFilterNet",
      sampleRateLabel: "48 kHz",
      cpuOnly: true,
      fileName: dfSpec?.fileName ?? deepFilterFileName(),
      sizeBytes: dfSpec?.expectedSize ?? 25197216,
      url: dfSpec?.url ?? "",
    },
  ];
}

export const CLEANUP_MODELS: readonly CleanupModelSpec[] = getCleanupModelSpecs();

export function resolveCleanupDir(): string {
  const override = process.env["POSTKIT_CLEANUP_DIR"]?.trim();
  if (override) return override;

  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"] || join(homedir(), "AppData", "Local");
    return join(localAppData, "postkit", "cleanup");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "postkit", "cleanup");
  }
  const xdgData = process.env["XDG_DATA_HOME"] || join(homedir(), ".local", "share");
  return join(xdgData, "postkit", "cleanup");
}

export function resolveCleanupModelsDir(): string {
  return join(resolveCleanupDir(), "models");
}

export function resolveCrispAsrRuntimeDir(): string {
  return join(resolveCleanupDir(), "crispasr");
}

function crispAsrBinaryName(): string {
  return process.platform === "win32" ? "crispasr.exe" : "crispasr";
}

function resolveDefaultThreads(): number {
  const count = cpus().length;
  return Math.max(1, Math.min(8, count > 1 ? count - 1 : 1));
}

async function fileExistsWithSize(filePath: string, minSize = 1024): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size >= minSize;
  } catch {
    return false;
  }
}

async function isRunnableBinary(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    const code = await runProcessExitCode(filePath, ["--help"], { timeoutMs: 3000 });
    return code === 0;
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

async function resolveCrispAsrBinary(): Promise<{
  binaryPath: string;
  source: ToolchainSource;
} | null> {
  const envPath = process.env["POSTKIT_CRISPASR_PATH"]?.trim();
  if (envPath && (await isRunnableBinary(envPath))) {
    return { binaryPath: envPath, source: "env" };
  }

  const managed = await findFileRecursive(resolveCrispAsrRuntimeDir(), crispAsrBinaryName());
  if (managed && (await isRunnableBinary(managed))) {
    return { binaryPath: managed, source: "managed" };
  }

  const sysPath = which("crispasr");
  if (sysPath && (await isRunnableBinary(sysPath))) {
    return { binaryPath: sysPath, source: "path" };
  }

  return null;
}

export function parseCrispAsrBackends(output: string): string[] {
  const match = /\[backends:\s*([^\]]+)\]/i.exec(output);
  if (!match?.[1]) return [];
  return match[1]
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

export async function detectCrispAsrGpuSupport(binaryPath: string | null): Promise<{
  hasGpu: boolean;
  gpuLabel: string;
  provider: string;
}> {
  if (!binaryPath) {
    return { hasGpu: false, gpuLabel: "GPU", provider: "cpu" };
  }

  let backends: string[] = [];
  const versionResult = await runProcess(binaryPath, ["--version"], {
    captureStdout: true,
    captureStderr: true,
    timeoutMs: 3000,
  }).catch(() => null);
  if (versionResult?.exitCode === 0) {
    backends = parseCrispAsrBackends(`${versionResult.stdout}\n${versionResult.stderr}`);
  }

  // When crispasr --version emits a [backends: ...] banner, treat it as authoritative.
  if (backends.length > 0) {
    if (backends.includes("cuda")) {
      return { hasGpu: true, gpuLabel: "GPU (CUDA)", provider: "cuda" };
    }
    if (backends.includes("metal")) {
      return { hasGpu: true, gpuLabel: "GPU (Metal)", provider: "metal" };
    }
    if (backends.includes("vulkan") && (await detectHostVulkanGpu())) {
      return { hasGpu: true, gpuLabel: "GPU (Vulkan)", provider: "vulkan" };
    }
    return { hasGpu: false, gpuLabel: "GPU", provider: "cpu" };
  }

  const dirEntries = await readdir(dirname(binaryPath)).catch(() => [] as string[]);
  const lower = dirEntries.map((name) => name.toLowerCase());
  const hasCuda = lower.some(
    (name) => name === "ggml-cuda.dll" || name.startsWith("libggml-cuda."),
  );
  if (hasCuda) {
    return { hasGpu: true, gpuLabel: "GPU (CUDA)", provider: "cuda" };
  }

  const hasMetal = await detectMetalBackend(binaryPath, new Set(lower));
  if (hasMetal) {
    return { hasGpu: true, gpuLabel: "GPU (Metal)", provider: "metal" };
  }

  const hasVulkan = lower.some(
    (name) => name === "ggml-vulkan.dll" || name.startsWith("libggml-vulkan."),
  );
  if (hasVulkan && (await detectHostVulkanGpu())) {
    return { hasGpu: true, gpuLabel: "GPU (Vulkan)", provider: "vulkan" };
  }

  return { hasGpu: false, gpuLabel: "GPU", provider: "cpu" };
}

function buildCleanupDeviceOptions(
  hasGpu: boolean,
  gpuLabel: string,
  binaryReady: boolean,
): { devices: CleanupDeviceOption[]; defaultDevice: CleanupDeviceId } {
  const cpuCount = cpus().length;
  const devices: CleanupDeviceOption[] = [
    {
      id: "auto",
      label: hasGpu ? `Auto (${gpuLabel})` : "Auto (CPU)",
      shortLabel: hasGpu ? gpuLabel.replace(/^GPU \((.+)\)$/, "$1") : "CPU",
      kind: "auto",
      available: true,
    },
    {
      id: "gpu",
      label: gpuLabel,
      shortLabel: gpuLabel.replace(/^GPU \((.+)\)$/, "$1"),
      kind: "gpu",
      available: hasGpu,
      reason: hasGpu
        ? undefined
        : binaryReady
          ? "No compatible GPU backend found"
          : "Download Sidon v0.1 q8_0 to enable GPU",
    },
    {
      id: "cpu",
      label: `CPU (${cpuCount} ${cpuCount === 1 ? "thread" : "threads"})`,
      shortLabel: "CPU",
      kind: "cpu",
      available: true,
    },
  ];
  return { devices, defaultDevice: "auto" };
}

async function isCleanupModelInstalled(spec: CleanupModelSpec, filePath: string): Promise<boolean> {
  // On a platform without a pinned DeepFilterNet download, preserve manual builds.
  if (spec.id === "deepfilternet3" && !spec.url) return isRunnableBinary(filePath);
  return hasExpectedFileSize(filePath, spec.sizeBytes);
}

async function listCleanupModels(): Promise<CleanupModelInfo[]> {
  const modelsDir = resolveCleanupModelsDir();
  return Promise.all(
    CLEANUP_MODELS.map(async (spec) => {
      const filePath = join(modelsDir, spec.fileName);
      const installed = await isCleanupModelInstalled(spec, filePath);
      return { ...spec, installed, filePath };
    }),
  );
}

export const getAudioCleanupStatus = (): Effect.Effect<AudioCleanupStatus> =>
  Effect.gen(function* () {
    const modelsDir = resolveCleanupModelsDir();
    const [bin, models] = yield* Effect.promise(() =>
      Promise.all([resolveCrispAsrBinary(), listCleanupModels()]),
    );
    const gpuInfo = yield* Effect.promise(() => detectCrispAsrGpuSupport(bin?.binaryPath ?? null));
    const { devices, defaultDevice } = buildCleanupDeviceOptions(
      gpuInfo.hasGpu,
      gpuInfo.gpuLabel,
      Boolean(bin),
    );
    const key = platformKey();
    const autoInstallSupported = Boolean(
      DEEPFILTER_BIN_MANIFEST[key] || CRISPASR_CPU_MANIFEST[key] || CRISPASR_VULKAN_MANIFEST[key],
    );

    const anyReady = models.some((m) => m.installed && (m.id === "deepfilternet3" || Boolean(bin)));

    return {
      ready: anyReady,
      crispAsrBinaryReady: Boolean(bin),
      crispAsrBinarySource: bin?.source,
      crispAsrBinaryPath: bin?.binaryPath,
      autoInstallSupported,
      devices,
      defaultDevice,
      modelsDir,
      models,
    };
  });

export const ensureCrispAsrBinary = (
  onProgress?: (progress: InstallProgress) => void,
  signal?: AbortSignal,
): Effect.Effect<AudioCleanupStatus, ConversionError> =>
  Effect.gen(function* () {
    if (signal?.aborted) return yield* new ConversionError({ message: DOWNLOAD_CANCELLED_MESSAGE });
    const existing = yield* Effect.promise(() => resolveCrispAsrBinary());
    if (existing) {
      return yield* getAudioCleanupStatus();
    }

    const key = platformKey();
    const vulkanSpec = CRISPASR_VULKAN_MANIFEST[key];
    const cpuSpec = CRISPASR_CPU_MANIFEST[key];
    if (!vulkanSpec && !cpuSpec) {
      return yield* new ConversionError({
        message:
          "Automatic CrispASR setup is not available on this platform. Set POSTKIT_CRISPASR_PATH to a local build.",
      });
    }

    const installSpec = async (spec: BinaryAssetSpec) => {
      if (signal?.aborted) throw createDownloadAbortError();
      const tempDir = await mkdtemp(join(tmpdir(), "postkit-crispasr-"));
      const archivePath = join(tempDir, spec.fileName);
      const extractDir = join(tempDir, "extracted");
      const runtimeDir = resolveCrispAsrRuntimeDir();
      try {
        await mkdir(extractDir, { recursive: true });
        await downloadToFile(
          spec.url,
          archivePath,
          spec.fileName,
          spec.expectedSize,
          onProgress,
          signal,
        );
        if (signal?.aborted) throw createDownloadAbortError();
        onProgress?.({ stage: "extracting", message: "Extracting CrispASR runtime..." });
        await extractRuntimeArchive(archivePath, extractDir, signal);
        if (signal?.aborted) throw createDownloadAbortError();

        const found = await findFileRecursive(extractDir, crispAsrBinaryName());
        if (!found) {
          throw new Error(`Archive did not contain ${crispAsrBinaryName()}`);
        }
        const sourceDir = dirname(found);
        const runtimeParent = dirname(runtimeDir);
        await mkdir(runtimeParent, { recursive: true });
        const stagingDir = join(runtimeParent, `.crispasr.staging-${randomUUID()}`);
        try {
          await cp(sourceDir, stagingDir, { recursive: true, verbatimSymlinks: true });
          const stagedBin = join(stagingDir, crispAsrBinaryName());
          if (process.platform !== "win32") {
            await chmod(stagedBin, 0o755).catch(() => {});
          }
          if (!(await isRunnableBinary(stagedBin))) {
            throw new Error(
              `Downloaded ${crispAsrBinaryName()} failed to run (--help check failed)`,
            );
          }
          if (signal?.aborted) throw createDownloadAbortError();
          await rm(runtimeDir, { recursive: true, force: true });
          await rename(stagingDir, runtimeDir);
        } catch (err) {
          await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
          throw err;
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    };

    yield* Effect.tryPromise({
      try: async () => {
        if (signal?.aborted) throw createDownloadAbortError();
        const useVulkan = Boolean(vulkanSpec) && (await detectHostVulkanGpu());
        if (signal?.aborted) throw createDownloadAbortError();
        if (useVulkan && vulkanSpec) {
          try {
            await installSpec(vulkanSpec);
            return;
          } catch (err) {
            if (signal?.aborted || isDownloadAbortError(err)) throw createDownloadAbortError();
            if (!cpuSpec) throw err;
            onProgress?.({
              stage: "downloading",
              message: "Vulkan runtime unavailable, downloading CPU runtime...",
              percent: 0,
            });
          }
        }
        if (!cpuSpec) {
          throw new Error("No compatible CrispASR runtime archive available.");
        }
        await installSpec(cpuSpec);
      },
      catch: (cause) =>
        new ConversionError({
          message:
            signal?.aborted || isDownloadAbortError(cause)
              ? DOWNLOAD_CANCELLED_MESSAGE
              : cause instanceof Error
                ? cause.message
                : "Failed setting up CrispASR",
          cause,
        }),
    });

    return yield* getAudioCleanupStatus();
  });

export const downloadCleanupModel = (
  modelId: CleanupModelId,
  onProgress?: (progress: InstallProgress) => void,
  signal?: AbortSignal,
): Effect.Effect<AudioCleanupStatus, ConversionError> =>
  Effect.gen(function* () {
    if (signal?.aborted) return yield* new ConversionError({ message: DOWNLOAD_CANCELLED_MESSAGE });
    const spec = CLEANUP_MODELS.find((m) => m.id === modelId);
    if (!spec) {
      return yield* new ConversionError({ message: `Unknown cleanup model: ${modelId}` });
    }

    if (modelId === "sidon-v0.1-q8_0") {
      const existingBin = yield* Effect.promise(() => resolveCrispAsrBinary());
      if (!existingBin) {
        yield* ensureCrispAsrBinary(onProgress, signal);
      }
    }

    if (signal?.aborted) {
      return yield* new ConversionError({ message: DOWNLOAD_CANCELLED_MESSAGE });
    }

    if (!spec.url) {
      return yield* new ConversionError({
        message: `${spec.label} does not have a prebuilt binary for this platform.`,
      });
    }

    const destPath = join(resolveCleanupModelsDir(), spec.fileName);
    const exists = yield* Effect.promise(() => isCleanupModelInstalled(spec, destPath));
    if (exists) {
      return yield* getAudioCleanupStatus();
    }

    yield* Effect.tryPromise({
      try: async () => {
        await downloadToFile(spec.url, destPath, spec.label, spec.sizeBytes, onProgress, signal);
        if (signal?.aborted) {
          await rm(destPath, { force: true }).catch(() => {});
          throw createDownloadAbortError();
        }
        if (modelId === "deepfilternet3") {
          if (process.platform !== "win32") {
            await chmod(destPath, 0o755).catch(() => {});
          }
          if (!(await isRunnableBinary(destPath))) {
            await rm(destPath, { force: true }).catch(() => {});
            throw new Error("Downloaded DeepFilterNet3 binary failed to run.");
          }
        }
        onProgress?.({ stage: "ready", message: `${spec.label} downloaded`, percent: 100 });
      },
      catch: (cause) =>
        new ConversionError({
          message:
            signal?.aborted || isDownloadAbortError(cause)
              ? DOWNLOAD_CANCELLED_MESSAGE
              : cause instanceof Error
                ? cause.message
                : `Failed downloading ${spec.label}`,
          cause,
        }),
    });

    return yield* getAudioCleanupStatus();
  });

export const deleteCleanupModel = (
  modelId: CleanupModelId,
): Effect.Effect<AudioCleanupStatus, ConversionError> =>
  Effect.gen(function* () {
    const spec = CLEANUP_MODELS.find((m) => m.id === modelId);
    if (!spec) {
      return yield* new ConversionError({ message: `Unknown cleanup model: ${modelId}` });
    }
    const destPath = join(resolveCleanupModelsDir(), spec.fileName);
    yield* Effect.tryPromise({
      try: () => rm(destPath, { force: true }),
      catch: (cause) =>
        new ConversionError({
          message: cause instanceof Error ? cause.message : `Failed deleting ${spec.label}`,
          cause,
        }),
    });
    return yield* getAudioCleanupStatus();
  });

export const uninstallCrispAsrBinary = (): Effect.Effect<AudioCleanupStatus, ConversionError> =>
  Effect.gen(function* () {
    const sidonSpec = CLEANUP_MODELS.find((m) => m.id === "sidon-v0.1-q8_0")!;
    const sidonInstalled = yield* Effect.promise(() =>
      hasExpectedFileSize(join(resolveCleanupModelsDir(), sidonSpec.fileName), sidonSpec.sizeBytes),
    );
    if (sidonInstalled) {
      return yield* new ConversionError({
        message: "Delete the downloaded Sidon v0.1 q8_0 model first before uninstalling CrispASR.",
      });
    }
    yield* Effect.tryPromise({
      try: () => rm(resolveCrispAsrRuntimeDir(), { recursive: true, force: true }),
      catch: (cause) =>
        new ConversionError({
          message: cause instanceof Error ? cause.message : "Failed uninstalling CrispASR",
          cause,
        }),
    });
    return yield* getAudioCleanupStatus();
  });

export function buildDeepFilterArgs(params: {
  inputWavPath: string;
  outputDir: string;
  attenuationDb?: number;
}): string[] {
  const atten =
    typeof params.attenuationDb === "number" && Number.isFinite(params.attenuationDb)
      ? Math.min(100, Math.max(1, Math.round(params.attenuationDb)))
      : 100;
  return ["-D", "-a", String(atten), "-o", params.outputDir, params.inputWavPath];
}

export function buildSidonArgs(params: {
  modelPath: string;
  inputWavPath: string;
  outputWavPath: string;
  useGpu: boolean;
  threads?: number;
}): string[] {
  const args = [
    "-m",
    params.modelPath,
    "-f",
    params.inputWavPath,
    "--s2s",
    "--s2s-output",
    params.outputWavPath,
    "-t",
    String(params.threads ?? resolveDefaultThreads()),
  ];
  if (!params.useGpu) {
    args.push("-ng");
  }
  return args;
}

async function runSimpleFfmpeg(
  ffmpegPath: string,
  args: string[],
  signal?: AbortSignal,
): Promise<void> {
  const proc = spawnProcess(ffmpegPath, args, { signal, stdout: "ignore" });
  const [code, stderr] = await Promise.all([proc.exited, readStreamToString(proc.stderr)]);
  signal?.throwIfAborted();
  if (code !== 0) {
    throw new Error(stderr.trim().split("\n").slice(-4).join("\n") || "FFmpeg failed.");
  }
}

function audioOutputArgs(format: AudioOutputFormat): string[] {
  if (format === "mp3") return ["-ar", "48000", "-c:a", "libmp3lame", "-q:a", "0"];
  if (format === "flac") return ["-ar", "48000", "-c:a", "flac"];
  return ["-ar", "48000", "-c:a", "pcm_s24le", "-rf64", "auto"];
}

export const cleanupMedia = (
  options: CleanupOptions,
  onProgress?: (progress: CleanupProgress) => void,
): Effect.Effect<CleanupResult, ConversionError | ProbeError | ToolchainError, ToolchainService> =>
  Effect.scoped(
    Effect.gen(function* () {
      const startedAt = Date.now();
      const spec = CLEANUP_MODELS.find((m) => m.id === options.modelId);
      if (!spec) {
        return yield* new ConversionError({ message: `Unknown cleanup model: ${options.modelId}` });
      }

      const baseName = parse(options.inputPath).name;
      const targetPath = join(options.outputDir, `${baseName}_clean.${options.outputFormat}`);
      const [resolvedInput, resolvedOutput] = yield* Effect.promise(() =>
        Promise.all([
          realpath(options.inputPath).catch(() => resolve(options.inputPath)),
          realpath(targetPath).catch(() => resolve(targetPath)),
        ]),
      );
      const samePath =
        process.platform === "win32" || process.platform === "darwin"
          ? resolvedInput.toLowerCase() === resolvedOutput.toLowerCase()
          : resolvedInput === resolvedOutput;
      if (samePath) {
        return yield* new ConversionError({
          message: "Output path cannot be the same as the input file.",
        });
      }

      const media = yield* probeMedia(options.inputPath);
      if (!media.hasAudio) {
        return yield* new ConversionError({ message: `${media.fileName} has no audio track.` });
      }

      const modelPath = join(resolveCleanupModelsDir(), spec.fileName);
      const installed = yield* Effect.promise(() => isCleanupModelInstalled(spec, modelPath));
      if (!installed) {
        return yield* new ConversionError({
          message: `${spec.label} is not downloaded. Download it in Audio Cleanup first.`,
        });
      }

      const toolchain = yield* ToolchainService;
      const { ffmpegPath, ffprobePath } = yield* toolchain.ensure();
      yield* Effect.tryPromise({
        try: () => mkdir(options.outputDir, { recursive: true }),
        catch: (cause) =>
          new ConversionError({
            message: `Cannot create output directory: ${options.outputDir}`,
            cause,
          }),
      });

      const tempOutPath = join(
        options.outputDir,
        `.${baseName}_clean.${randomUUID()}.${options.outputFormat}`,
      );
      const tempDir = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => mkdtemp(join(tmpdir(), "postkit-cleanup-")),
          catch: (cause) =>
            new ConversionError({
              message: "Cannot create temp directory for audio cleanup.",
              cause,
            }),
        }),
        (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true }).catch(() => {})),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => rm(tempOutPath, { force: true }).catch(() => {})),
      );

      let executionProvider = "cpu";
      let deviceWarning: string | undefined;

      const outputPath = yield* Effect.tryPromise({
        try: async (signal) => {
          if (options.modelId === "deepfilternet3") {
            onProgress?.({ stage: "decoding", percent: 10, message: "Decoding audio (48 kHz)..." });
            const inputWav = join(tempDir, "input.wav");
            const outDir = join(tempDir, "out");
            // Delay compensation drops the last 30 ms. Feed the model extra silence
            // so it can process the actual tail, then trim to the decoded sample count.
            const padSamples = 4800;
            await mkdir(outDir, { recursive: true });
            await runSimpleFfmpeg(
              ffmpegPath,
              [
                "-y",
                "-hide_banner",
                "-nostdin",
                "-loglevel",
                "error",
                "-i",
                options.inputPath,
                "-map",
                "0:a:0",
                "-af",
                `aresample=48000,apad=pad_len=${padSamples}`,
                "-c:a",
                "pcm_s16le",
                inputWav,
              ],
              signal,
            );

            // A container's duration may include video, timestamps or codec padding.
            const length = await runProcess(
              ffprobePath,
              ["-v", "error", "-show_entries", "stream=duration_ts", "-of", "csv=p=0", inputWav],
              { signal },
            );
            signal.throwIfAborted();
            const samples = Number(length.stdout.trim()) - padSamples;
            if (length.exitCode !== 0 || !Number.isSafeInteger(samples) || samples <= 0) {
              throw new Error("Could not read the decoded audio length.");
            }
            onProgress?.({
              stage: "cleaning",
              percent: 30,
              message: "Cleaning audio with DeepFilterNet3...",
            });
            const dfProc = spawnProcess(
              modelPath,
              buildDeepFilterArgs({
                inputWavPath: inputWav,
                outputDir: outDir,
                attenuationDb: options.attenuationDb,
              }),
              { signal, stdout: "ignore" },
            );
            const [dfCode, dfErr] = await Promise.all([
              dfProc.exited,
              readStreamToString(dfProc.stderr),
            ]);
            signal.throwIfAborted();
            if (dfCode !== 0) {
              throw new Error(
                dfErr.trim().split("\n").slice(-4).join("\n") || "DeepFilterNet3 failed.",
              );
            }

            const cleanedWav = join(outDir, basename(inputWav));
            if (!(await fileExistsWithSize(cleanedWav, 64))) {
              throw new Error("DeepFilterNet3 did not produce an output file.");
            }

            onProgress?.({ stage: "encoding", percent: 85, message: "Writing cleaned audio..." });
            await runSimpleFfmpeg(
              ffmpegPath,
              [
                "-y",
                "-hide_banner",
                "-nostdin",
                "-loglevel",
                "error",
                "-i",
                cleanedWav,
                "-af",
                `atrim=end_sample=${samples}`,
                ...audioOutputArgs(options.outputFormat),
                tempOutPath,
              ],
              signal,
            );
            executionProvider = "cpu";
          } else {
            const bin = await resolveCrispAsrBinary();
            if (!bin) {
              throw new Error(
                "CrispASR runtime is missing. Re-download Sidon v0.1 q8_0 in Audio Cleanup.",
              );
            }
            const gpuInfo = await detectCrispAsrGpuSupport(bin.binaryPath);
            const requestedDevice = options.device ?? "auto";
            let useGpu: boolean;
            if (requestedDevice === "cpu") {
              useGpu = false;
            } else if (requestedDevice === "auto") {
              useGpu = gpuInfo.hasGpu;
            } else {
              if (!gpuInfo.hasGpu) {
                throw new Error(
                  "GPU acceleration isn't available yet. Switch Device to Auto or CPU.",
                );
              }
              useGpu = true;
            }

            onProgress?.({ stage: "decoding", percent: 10, message: "Decoding audio (16 kHz)..." });
            const inputWav = join(tempDir, "input_16k.wav");
            const cleanedWav = join(tempDir, "restored_48k.wav");
            await runSimpleFfmpeg(
              ffmpegPath,
              [
                "-y",
                "-hide_banner",
                "-nostdin",
                "-loglevel",
                "error",
                "-i",
                options.inputPath,
                "-map",
                "0:a:0",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-c:a",
                "pcm_s16le",
                inputWav,
              ],
              signal,
            );

            const runSidon = async (gpu: boolean) => {
              const proc = spawnProcess(
                bin.binaryPath,
                buildSidonArgs({
                  modelPath,
                  inputWavPath: inputWav,
                  outputWavPath: cleanedWav,
                  useGpu: gpu,
                }),
                { signal, stdout: "ignore" },
              );
              const [code, stderr] = await Promise.all([
                proc.exited,
                readStreamToString(proc.stderr),
              ]);
              signal.throwIfAborted();
              if (code !== 0) {
                throw new Error(
                  stderr.trim().split("\n").slice(-6).join("\n") ||
                    `CrispASR exited with code ${code}.`,
                );
              }
            };

            onProgress?.({
              stage: "cleaning",
              percent: 30,
              message: "Restoring speech with Sidon v0.1...",
            });

            try {
              await runSidon(useGpu);
              executionProvider = useGpu ? gpuInfo.provider : "cpu";
            } catch (err) {
              signal.throwIfAborted();
              if (!useGpu || requestedDevice !== "auto") throw err;
              onProgress?.({
                stage: "cleaning",
                percent: 30,
                message: "GPU failed; retrying Sidon on CPU...",
              });
              await runSidon(false);
              executionProvider = "cpu";
              deviceWarning = "GPU acceleration failed; fell back to CPU.";
            }

            if (!(await fileExistsWithSize(cleanedWav, 64))) {
              throw new Error("Sidon did not produce an output file.");
            }

            onProgress?.({ stage: "encoding", percent: 85, message: "Writing cleaned audio..." });
            await runSimpleFfmpeg(
              ffmpegPath,
              [
                "-y",
                "-hide_banner",
                "-nostdin",
                "-loglevel",
                "error",
                "-i",
                cleanedWav,
                ...audioOutputArgs(options.outputFormat),
                tempOutPath,
              ],
              signal,
            );
          }

          const saved = await publishOutput(tempOutPath, targetPath, signal);
          onProgress?.({ stage: "encoding", percent: 100, message: "Cleanup complete" });
          return saved;
        },
        catch: (cause) =>
          new ConversionError({
            message: cause instanceof Error ? cause.message : "Audio cleanup failed.",
            cause,
          }),
      });

      return {
        inputPath: options.inputPath,
        outputPath,
        durationMs: Date.now() - startedAt,
        modelId: options.modelId,
        executionProvider,
        ...(deviceWarning ? { deviceWarning } : {}),
      };
    }),
  );

export const cleanupBatchMedia = (
  options: BatchCleanupOptions,
  callbacks: {
    onItemStart?: (itemId: string) => void;
    onItemProgress?: (itemId: string, progress: CleanupProgress) => void;
    onItemComplete?: (itemId: string, result: CleanupResult) => void;
    onItemError?: (itemId: string, message: string) => void;
  } = {},
): Effect.Effect<BatchCleanupResult, never, ToolchainService> =>
  Effect.gen(function* () {
    const startedAt = Date.now();
    const results = yield* Effect.forEach(
      options.items,
      (item) => {
        callbacks.onItemStart?.(item.id);
        return cleanupMedia(item, (progress) => callbacks.onItemProgress?.(item.id, progress)).pipe(
          Effect.result,
          Effect.map((outcome): CleanupBatchItemResult => {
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
