import { createHash } from "node:crypto";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { cpus, homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";

import { Effect } from "effect";

import {
  alignWordsWithFuseAlign,
  FUSEALIGN_FILE_NAME,
  FUSEALIGN_ID,
  FUSEALIGN_LABEL,
  FUSEALIGN_REPO_URL,
  FUSEALIGN_SIZE_BYTES,
  FUSEALIGN_URL,
  groupWordsIntoShortSegments,
  makeTimingsGapless,
} from "./align.js";
import { ConversionError, type ToolchainError } from "./errors.js";
import { probeMedia } from "./probe.js";
import {
  readStreamToString,
  runProcess,
  runProcessExitCode,
  spawnProcess,
  which,
} from "./process.js";
import { ToolchainService } from "./toolchain.js";
import type {
  AlignerModelInfo,
  BatchTranscribeOptions,
  BatchTranscribeResult,
  CaptionMode,
  InstallProgress,
  ParsedTranscriptFile,
  ToolchainSource,
  TranscribeBatchItemResult,
  TranscribeDeviceId,
  TranscribeDeviceOption,
  TranscribeOptions,
  TranscribeProgress,
  TranscribeResult,
  TranscribeStatus,
  TranscriptOutputFormat,
  TranscriptSegment,
  TranscriptWord,
  WhisperLanguageInfo,
  WhisperModelId,
  WhisperModelInfo,
} from "./types.js";

const WHISPER_RELEASE_TAG = "b5907";
const WHISPER_RELEASE_BASE = `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_RELEASE_TAG}`;
const WHISPER_VULKAN_RELEASE_BASE = `https://github.com/dhrvjgd/postkit/releases/download/whisper-${WHISPER_RELEASE_TAG}-vulkan`;
const HF_WHISPER_BASE = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main";

interface WhisperArchiveSpec {
  readonly url: string;
  readonly archiveName: string;
  readonly expectedSize: number;
  readonly variant: "vulkan" | "cpu";
}

// CPU-only upstream builds (fallback when no Vulkan GPU/driver is available).
// Intentionally never downloads CUDA archives.
const WHISPER_CPU_MANIFEST: Record<string, WhisperArchiveSpec> = {
  "linux-x64": {
    url: `${WHISPER_RELEASE_BASE}/whisper-bin-ubuntu-x64.tar.gz`,
    archiveName: "whisper-bin-ubuntu-x64.tar.gz",
    expectedSize: 10413708,
    variant: "cpu",
  },
  "linux-arm64": {
    url: `${WHISPER_RELEASE_BASE}/whisper-bin-ubuntu-arm64.tar.gz`,
    archiveName: "whisper-bin-ubuntu-arm64.tar.gz",
    expectedSize: 4623550,
    variant: "cpu",
  },
  "win32-x64": {
    url: `${WHISPER_RELEASE_BASE}/whisper-bin-x64.zip`,
    archiveName: "whisper-bin-x64.zip",
    expectedSize: 9168428,
    variant: "cpu",
  },
  "win32-arm64": {
    url: `${WHISPER_RELEASE_BASE}/whisper-bin-win-cpu-arm64.zip`,
    archiveName: "whisper-bin-win-cpu-arm64.zip",
    expectedSize: 4379517,
    variant: "cpu",
  },
};

// PostKit CI-built Vulkan archives (NVIDIA, AMD, Intel + dynamic CPU fallback).
const WHISPER_VULKAN_MANIFEST: Record<string, WhisperArchiveSpec> = {
  "linux-x64": {
    url: `${WHISPER_VULKAN_RELEASE_BASE}/whisper-vulkan-linux-x64.tar.gz`,
    archiveName: "whisper-vulkan-linux-x64.tar.gz",
    expectedSize: 0,
    variant: "vulkan",
  },
  "win32-x64": {
    url: `${WHISPER_VULKAN_RELEASE_BASE}/whisper-vulkan-win-x64.zip`,
    archiveName: "whisper-vulkan-win-x64.zip",
    expectedSize: 0,
    variant: "vulkan",
  },
};

export const WHISPER_LANGUAGES_99: readonly WhisperLanguageInfo[] = [
  { code: "af", name: "Afrikaans" },
  { code: "sq", name: "Albanian" },
  { code: "am", name: "Amharic" },
  { code: "ar", name: "Arabic" },
  { code: "hy", name: "Armenian" },
  { code: "as", name: "Assamese" },
  { code: "az", name: "Azerbaijani" },
  { code: "ba", name: "Bashkir" },
  { code: "eu", name: "Basque" },
  { code: "be", name: "Belarusian" },
  { code: "bn", name: "Bengali" },
  { code: "bs", name: "Bosnian" },
  { code: "br", name: "Breton" },
  { code: "bg", name: "Bulgarian" },
  { code: "ca", name: "Catalan" },
  { code: "zh", name: "Chinese" },
  { code: "hr", name: "Croatian" },
  { code: "cs", name: "Czech" },
  { code: "da", name: "Danish" },
  { code: "nl", name: "Dutch" },
  { code: "en", name: "English" },
  { code: "et", name: "Estonian" },
  { code: "fo", name: "Faroese" },
  { code: "fi", name: "Finnish" },
  { code: "fr", name: "French" },
  { code: "gl", name: "Galician" },
  { code: "ka", name: "Georgian" },
  { code: "de", name: "German" },
  { code: "el", name: "Greek" },
  { code: "gu", name: "Gujarati" },
  { code: "ht", name: "Haitian Creole" },
  { code: "ha", name: "Hausa" },
  { code: "haw", name: "Hawaiian" },
  { code: "he", name: "Hebrew" },
  { code: "hi", name: "Hindi" },
  { code: "hu", name: "Hungarian" },
  { code: "is", name: "Icelandic" },
  { code: "id", name: "Indonesian" },
  { code: "it", name: "Italian" },
  { code: "ja", name: "Japanese" },
  { code: "jw", name: "Javanese" },
  { code: "kn", name: "Kannada" },
  { code: "kk", name: "Kazakh" },
  { code: "km", name: "Khmer" },
  { code: "ko", name: "Korean" },
  { code: "lo", name: "Lao" },
  { code: "la", name: "Latin" },
  { code: "lv", name: "Latvian" },
  { code: "ln", name: "Lingala" },
  { code: "lt", name: "Lithuanian" },
  { code: "lb", name: "Luxembourgish" },
  { code: "mk", name: "Macedonian" },
  { code: "mg", name: "Malagasy" },
  { code: "ms", name: "Malay" },
  { code: "ml", name: "Malayalam" },
  { code: "mt", name: "Maltese" },
  { code: "mi", name: "Maori" },
  { code: "mr", name: "Marathi" },
  { code: "mn", name: "Mongolian" },
  { code: "my", name: "Myanmar" },
  { code: "ne", name: "Nepali" },
  { code: "no", name: "Norwegian" },
  { code: "nn", name: "Nynorsk" },
  { code: "oc", name: "Occitan" },
  { code: "ps", name: "Pashto" },
  { code: "fa", name: "Persian" },
  { code: "pl", name: "Polish" },
  { code: "pt", name: "Portuguese" },
  { code: "pa", name: "Punjabi" },
  { code: "ro", name: "Romanian" },
  { code: "ru", name: "Russian" },
  { code: "sa", name: "Sanskrit" },
  { code: "sr", name: "Serbian" },
  { code: "sn", name: "Shona" },
  { code: "sd", name: "Sindhi" },
  { code: "si", name: "Sinhala" },
  { code: "sk", name: "Slovak" },
  { code: "sl", name: "Slovenian" },
  { code: "so", name: "Somali" },
  { code: "es", name: "Spanish" },
  { code: "su", name: "Sundanese" },
  { code: "sw", name: "Swahili" },
  { code: "sv", name: "Swedish" },
  { code: "tl", name: "Tagalog" },
  { code: "tg", name: "Tajik" },
  { code: "ta", name: "Tamil" },
  { code: "tt", name: "Tatar" },
  { code: "te", name: "Telugu" },
  { code: "th", name: "Thai" },
  { code: "bo", name: "Tibetan" },
  { code: "tr", name: "Turkish" },
  { code: "tk", name: "Turkmen" },
  { code: "uk", name: "Ukrainian" },
  { code: "ur", name: "Urdu" },
  { code: "uz", name: "Uzbek" },
  { code: "vi", name: "Vietnamese" },
  { code: "cy", name: "Welsh" },
  { code: "yi", name: "Yiddish" },
  { code: "yo", name: "Yoruba" },
];

export const WHISPER_LANGUAGES_V3: readonly WhisperLanguageInfo[] = [
  ...WHISPER_LANGUAGES_99,
  { code: "yue", name: "Cantonese" },
].sort((a, b) => a.name.localeCompare(b.name));

export const WHISPER_LANGUAGES_HINGLISH: readonly WhisperLanguageInfo[] = [
  { code: "en", name: "English" },
  { code: "hi", name: "Hindi (Roman script)" },
  { code: "hi-en", name: "Hinglish" },
];

export interface WhisperModelSpec {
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
}

export const WHISPER_MODELS: readonly WhisperModelSpec[] = [
  {
    id: "large-v3-q5_0",
    label: "Whisper Large v3 q5_0",
    description: "Highest accuracy across 100 languages, with English translation.",
    languages: "multilingual",
    languagesLabel: "100 languages",
    supportedLanguages: WHISPER_LANGUAGES_V3,
    supportsTranslation: true,
    accuracy: "Highest",
    speed: "Slow",
    fileName: "ggml-large-v3-q5_0.bin",
    sizeBytes: 1081140203,
    url: `${HF_WHISPER_BASE}/ggml-large-v3-q5_0.bin`,
  },
  {
    id: "large-v3-turbo-q5_0",
    label: "Whisper Large v3 Turbo q5_0 (Recommended)",
    description:
      "Much faster than Large v3 with nearly the same accuracy across 100 languages. Transcription only.",
    languages: "multilingual",
    languagesLabel: "100 languages",
    supportedLanguages: WHISPER_LANGUAGES_V3,
    supportsTranslation: false,
    accuracy: "Very high",
    speed: "Fast",
    fileName: "ggml-large-v3-turbo-q5_0.bin",
    sizeBytes: 574041195,
    url: `${HF_WHISPER_BASE}/ggml-large-v3-turbo-q5_0.bin`,
  },
  {
    id: "hindi2hinglish-apex-q8_0",
    label: "Whisper Hindi2Hinglish Apex q8_0",
    description:
      "Turns Hindi and mixed Hindi–English speech directly into Roman script (Hinglish).",
    languages: "hinglish",
    languagesLabel: "Hinglish (HI + EN)",
    supportedLanguages: WHISPER_LANGUAGES_HINGLISH,
    supportsTranslation: false,
    forcedLanguage: "en",
    accuracy: "Highest (Hinglish)",
    speed: "Fast",
    fileName: "ggml-apex-hinglish-q8_0.bin",
    sizeBytes: 874188075,
    url: "https://huggingface.co/Marquestra/Whisper-Hindi2Hinglish-Apex-GGML/resolve/main/ggml-apex-hinglish-q8_0.bin",
  },
  {
    id: "small",
    label: "Whisper Small",
    description: "Balanced speed and accuracy across 99 languages, with English translation.",
    languages: "multilingual",
    languagesLabel: "99 languages",
    supportedLanguages: WHISPER_LANGUAGES_99,
    supportsTranslation: true,
    accuracy: "Good",
    speed: "Fast",
    fileName: "ggml-small.bin",
    sizeBytes: 487601967,
    url: `${HF_WHISPER_BASE}/ggml-small.bin`,
  },
  {
    id: "base",
    label: "Whisper Base",
    description: "Fastest option for quick drafts and previews, with English translation.",
    languages: "multilingual",
    languagesLabel: "99 languages",
    supportedLanguages: WHISPER_LANGUAGES_99,
    supportsTranslation: true,
    accuracy: "Basic",
    speed: "Fastest",
    fileName: "ggml-base.bin",
    sizeBytes: 147951465,
    url: `${HF_WHISPER_BASE}/ggml-base.bin`,
  },
];

export function resolveWhisperDir(): string {
  const override = process.env["POSTKIT_WHISPER_DIR"]?.trim();
  if (override) return override;

  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"] || join(homedir(), "AppData", "Local");
    return join(localAppData, "postkit", "whisper");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "postkit", "whisper");
  }
  const xdgData = process.env["XDG_DATA_HOME"] || join(homedir(), ".local", "share");
  return join(xdgData, "postkit", "whisper");
}

export function resolveWhisperModelsDir(): string {
  return join(resolveWhisperDir(), "models");
}

export function resolveAlignerDir(): string {
  return join(resolveWhisperDir(), "aligner");
}

function resolveAlignerRuntimeDir(): string {
  return join(resolveAlignerDir(), "runtime");
}

function fuseAlignBinaryName(): string {
  return process.platform === "win32" ? "fusealign-cli.exe" : "fusealign-cli";
}

function hasFuseAlignBuildTools(): boolean {
  const hasGit = Boolean(which("git"));
  const hasCmake = Boolean(which("cmake"));
  const hasCompiler = Boolean(
    which("g++") ||
    which("c++") ||
    which("clang++") ||
    (process.platform === "win32" && which("cl")),
  );
  return hasGit && hasCmake && hasCompiler;
}

async function isRunnableFuseAlign(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    const code = await runProcessExitCode(filePath, ["--help"]);
    return code === 0;
  } catch {
    return false;
  }
}

async function resolveFuseAlignBinary(): Promise<{
  binaryPath: string;
  source: ToolchainSource;
} | null> {
  const envPath = process.env["POSTKIT_FUSEALIGN_PATH"]?.trim();
  if (envPath && (await isRunnableFuseAlign(envPath))) {
    return { binaryPath: envPath, source: "env" };
  }

  const managedPath = join(resolveAlignerRuntimeDir(), fuseAlignBinaryName());
  if (await isRunnableFuseAlign(managedPath)) {
    return { binaryPath: managedPath, source: "managed" };
  }

  const sysPath = which("fusealign-cli");
  if (sysPath && (await isRunnableFuseAlign(sysPath))) {
    return { binaryPath: sysPath, source: "path" };
  }

  return null;
}

async function getAlignerInfo(): Promise<AlignerModelInfo> {
  const filePath = join(resolveAlignerDir(), FUSEALIGN_FILE_NAME);
  const [installed, bin] = await Promise.all([
    fileExistsWithSize(filePath, Math.min(1024 * 1024, FUSEALIGN_SIZE_BYTES)),
    resolveFuseAlignBinary(),
  ]);
  return {
    id: FUSEALIGN_ID,
    label: FUSEALIGN_LABEL,
    fileName: FUSEALIGN_FILE_NAME,
    sizeBytes: FUSEALIGN_SIZE_BYTES,
    url: FUSEALIGN_URL,
    installed,
    filePath,
    binaryReady: Boolean(bin),
    binaryPath: bin?.binaryPath,
    buildToolsAvailable: hasFuseAlignBuildTools(),
  };
}

function resolveWhisperRuntimeDir(): string {
  return join(resolveWhisperDir(), "runtime");
}

function whisperBinaryName(): string {
  return process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
}

function platformKey(): string {
  return `${process.platform}-${process.arch}`;
}

async function fileExistsWithSize(filePath: string, minSize = 1024): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size >= minSize;
  } catch {
    return false;
  }
}

async function isRunnableWhisper(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    const code = await runProcessExitCode(filePath, ["--help"]);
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

async function resolveWhisperBinary(): Promise<{
  binaryPath: string;
  source: ToolchainSource;
} | null> {
  const envPath = process.env["POSTKIT_WHISPER_PATH"]?.trim();
  if (envPath && (await isRunnableWhisper(envPath))) {
    return { binaryPath: envPath, source: "env" };
  }

  const runtimeDir = resolveWhisperRuntimeDir();
  const managedCandidate = await findFileRecursive(runtimeDir, whisperBinaryName());
  if (managedCandidate && (await isRunnableWhisper(managedCandidate))) {
    return { binaryPath: managedCandidate, source: "managed" };
  }

  for (const name of ["whisper-cli", "whisper-cpp"]) {
    const sysPath = which(name);
    if (sysPath && (await isRunnableWhisper(sysPath))) {
      return { binaryPath: sysPath, source: "path" };
    }
  }

  return null;
}

async function listWhisperModels(): Promise<WhisperModelInfo[]> {
  const modelsDir = resolveWhisperModelsDir();
  return Promise.all(
    WHISPER_MODELS.map(async (spec) => {
      const filePath = join(modelsDir, spec.fileName);
      const installed = await fileExistsWithSize(filePath, Math.min(1024 * 1024, spec.sizeBytes));
      return { ...spec, installed, filePath };
    }),
  );
}

function formatWhisperProviderShortLabel(provider: string): string {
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

export function resolveDefaultWhisperThreads(cpuCount = cpus().length): number {
  return Math.max(1, Math.min(8, cpuCount > 1 ? cpuCount - 1 : 1));
}

let hostVulkanCache: boolean | null = null;

/**
 * Checks whether the current host appears to have a usable Vulkan GPU/runtime
 * (never downloads or probes CUDA). Result is cached per process.
 */
async function detectHostVulkanGpu(): Promise<boolean> {
  if (hostVulkanCache !== null) return hostVulkanCache;

  let supported = false;
  try {
    if (process.platform === "linux") {
      const renderNodes = await readdir("/dev/dri").catch(() => [] as string[]);
      const hasRenderNode = renderNodes.some((name) => name.startsWith("renderD"));
      if (hasRenderNode) {
        const hasLibVulkan =
          (await fileExistsWithSize("/usr/lib/libvulkan.so.1", 1)) ||
          (await fileExistsWithSize("/usr/lib/x86_64-linux-gnu/libvulkan.so.1", 1)) ||
          (await fileExistsWithSize("/usr/lib64/libvulkan.so.1", 1)) ||
          Boolean(which("vulkaninfo"));
        if (hasLibVulkan) {
          supported = true;
        } else {
          const ldconfig = await runProcess("ldconfig", ["-p"], {
            captureStdout: true,
            captureStderr: false,
          }).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
          supported = ldconfig.exitCode === 0 && ldconfig.stdout.includes("libvulkan.so.1");
        }
      }
    } else if (process.platform === "win32") {
      const sysRoot = process.env["SystemRoot"] || "C:\\Windows";
      const hasVulkanDll = await fileExistsWithSize(join(sysRoot, "System32", "vulkan-1.dll"), 1);
      if (hasVulkanDll) {
        const ps = await runProcess(
          "powershell",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "(Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name)",
          ],
          { captureStdout: true, captureStderr: false },
        ).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
        const gpus = ps.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !/microsoft basic display/i.test(line));
        supported = ps.exitCode === 0 ? gpus.length > 0 : true;
      }
    }
  } catch {
    supported = false;
  }

  hostVulkanCache = supported;
  return supported;
}

async function detectWhisperBackends(binaryPath: string | null): Promise<{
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
    [...lower].some(
      (f) =>
        f.startsWith("libggml-cuda.so") ||
        f.startsWith("libggml-cuda.") ||
        f.startsWith("cublas64_"),
    );
  const hasVulkanLib =
    lower.has("ggml-vulkan.dll") ||
    [...lower].some((f) => f.startsWith("libggml-vulkan.so") || f.startsWith("libggml-vulkan."));
  const hasVulkan = hasVulkanLib && (await detectHostVulkanGpu());
  const hasMetal =
    (process.platform === "darwin" && process.arch === "arm64") ||
    [...lower].some((f) => f.startsWith("libggml-metal."));

  return { hasCuda, hasVulkan, hasMetal };
}

function buildTranscribeDeviceOptions(
  binaryPath: string | null,
  detected: { hasCuda: boolean; hasVulkan: boolean; hasMetal: boolean },
): {
  devices: TranscribeDeviceOption[];
  defaultDevice: TranscribeDeviceId;
} {
  const bestGpu = detected.hasVulkan
    ? "vulkan"
    : detected.hasMetal
      ? "metal"
      : detected.hasCuda
        ? "cuda"
        : null;
  const bestLabel = bestGpu ? "GPU" : "CPU";
  const missingReason = !binaryPath ? "Set up first" : "Not available (CPU only)";

  const devices: TranscribeDeviceOption[] = [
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
    defaultDevice: "auto",
  };
}

export function resolveDtwPreset(modelId: WhisperModelId): string {
  switch (modelId) {
    case "large-v3-q5_0":
      return "large.v3";
    case "large-v3-turbo-q5_0":
    case "hindi2hinglish-apex-q8_0":
      return "large.v3.turbo";
    case "small":
      return "small";
    case "base":
      return "base";
  }
}

export function buildWhisperCliArgs(params: {
  modelPath: string;
  wavPath: string;
  outputPrefix: string;
  language: string;
  translateToEnglish?: boolean;
  useGpu: boolean;
  threads?: number;
  deviceIndex?: number;
  captionMode?: CaptionMode;
  dtwPreset?: string;
}): string[] {
  const args: string[] = [
    "-m",
    params.modelPath,
    "-f",
    params.wavPath,
    "-ojf",
    "-of",
    params.outputPrefix,
    "-pp",
    "-np",
    "-t",
    String(params.threads ?? resolveDefaultWhisperThreads()),
    "-l",
    params.language || "auto",
  ];

  if (params.captionMode === "word") {
    args.push("-ml", "1", "-sow");
  } else if (params.captionMode === "short") {
    args.push("-ml", "24", "-sow");
  }

  if (params.dtwPreset) {
    // DTW requires cross-attention weights, which flash attention (default in b5907) omits.
    args.push("-dtw", params.dtwPreset, "-nfa");
  }

  if (params.useGpu) {
    args.push("-dev", String(params.deviceIndex ?? 0));
  } else {
    args.push("-ng");
  }

  if (params.translateToEnglish) {
    args.push("-tr");
  }

  return args;
}

/**
 * Reports whether `whisper-cli` and each curated GGML model are installed locally.
 */
export const getTranscribeStatus = (): Effect.Effect<TranscribeStatus> =>
  Effect.promise(async () => {
    const managedDir = resolveWhisperDir();
    const modelsDir = resolveWhisperModelsDir();
    const autoInstallSupported = Boolean(
      WHISPER_VULKAN_MANIFEST[platformKey()] ?? WHISPER_CPU_MANIFEST[platformKey()],
    );
    const [bin, models, aligner] = await Promise.all([
      resolveWhisperBinary(),
      listWhisperModels(),
      getAlignerInfo(),
    ]);
    const detected = await detectWhisperBackends(bin?.binaryPath ?? null);
    const { devices, defaultDevice } = buildTranscribeDeviceOptions(
      bin?.binaryPath ?? null,
      detected,
    );
    const anyModelInstalled = models.some((m) => m.installed);

    return {
      ready: Boolean(bin) && anyModelInstalled,
      binaryReady: Boolean(bin),
      binarySource: bin?.source,
      binaryPath: bin?.binaryPath,
      autoInstallSupported,
      devices,
      defaultDevice,
      managedDir,
      modelsDir,
      models,
      aligner,
      error:
        !bin && !autoInstallSupported
          ? "Automatic whisper.cpp downloads are unavailable on this platform. Install via `brew install whisper-cpp` or set POSTKIT_WHISPER_PATH."
          : undefined,
    };
  });

async function downloadToFile(
  url: string,
  destPath: string,
  label: string,
  expectedSize: number,
  onProgress?: (progress: InstallProgress) => void,
): Promise<void> {
  const headers: Record<string, string> = { "User-Agent": "postkit-whisper-installer" };
  const ghToken = process.env["GITHUB_TOKEN"]?.trim();
  if (ghToken && url.includes("github.com")) {
    headers["Authorization"] = `Bearer ${ghToken}`;
  }

  const response = await fetch(url, { headers, redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (${response.status} ${response.statusText}) for ${label}`);
  }

  const totalBytes = Number(response.headers.get("content-length")) || expectedSize || 0;
  const hasher = createHash("sha256");
  await mkdir(dirname(destPath), { recursive: true });
  const tempPath = `${destPath}.part-${Date.now()}`;
  const handle = await open(tempPath, "w");
  const reader = response.body.getReader();

  let received = 0;
  let lastPercent = -1;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      hasher.update(value);
      let offset = 0;
      while (offset < value.byteLength) {
        const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset);
        offset += bytesWritten;
      }
      received += value.byteLength;
      if (totalBytes > 0) {
        const percent = Math.min(99, Math.round((received / totalBytes) * 100));
        if (percent !== lastPercent) {
          lastPercent = percent;
          onProgress?.({
            stage: "downloading",
            message: `Downloading ${label} (${percent}%)`,
            percent,
          });
        }
      }
    }
    await handle.close();
  } catch (err) {
    await handle.close().catch(() => {});
    await rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }

  onProgress?.({ stage: "verifying", message: `Verifying ${label}...` });
  if (expectedSize > 0 && received !== expectedSize) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw new Error(`Size mismatch for ${label}: expected ${expectedSize} bytes, got ${received}`);
  }
  hasher.digest("hex");
  await rename(tempPath, destPath);
}

async function extractWhisperArchive(archivePath: string, destDir: string): Promise<void> {
  if (process.platform === "win32" && archivePath.endsWith(".zip")) {
    const systemTar = join(process.env["SystemRoot"] || "C:\\Windows", "System32", "tar.exe");
    const tarResult = await runProcess(systemTar, ["-xf", archivePath, "-C", destDir]).catch(
      () => ({ exitCode: 1, stdout: "", stderr: "" }),
    );
    if (tarResult.exitCode === 0) return;

    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      `[System.IO.Compression.ZipFile]::ExtractToDirectory('${archivePath.replace(/'/g, "''")}', '${destDir.replace(/'/g, "''")}')`,
    ].join("; ");
    const encoded = Buffer.from(psScript, "utf16le").toString("base64");
    const psResult = await runProcess("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      encoded,
    ]);
    if (psResult.exitCode !== 0) {
      throw new Error(psResult.stderr.trim() || `Failed extracting ${basename(archivePath)}`);
    }
    return;
  }

  const result = await runProcess(
    archivePath.endsWith(".tar.gz") ? "tar" : "unzip",
    archivePath.endsWith(".tar.gz")
      ? ["-xzf", archivePath, "-C", destDir]
      : ["-q", "-o", archivePath, "-d", destDir],
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || `Failed extracting ${basename(archivePath)}`);
  }
}

/**
 * Downloads and extracts the prebuilt `whisper.cpp` runtime (preserving shared libraries).
 * Detects Vulkan GPU support and downloads the CI-built Vulkan archive when available,
 * falling back to the upstream CPU archive. Never downloads CUDA.
 */
export const ensureWhisperBinary = (
  onProgress?: (progress: InstallProgress) => void,
): Effect.Effect<TranscribeStatus, ConversionError> =>
  Effect.gen(function* () {
    const existing = yield* Effect.promise(() => resolveWhisperBinary());
    if (existing) {
      return yield* getTranscribeStatus();
    }

    const key = platformKey();
    const cpuSpec = WHISPER_CPU_MANIFEST[key];
    const vulkanSpec = WHISPER_VULKAN_MANIFEST[key];
    if (!cpuSpec && !vulkanSpec) {
      return yield* new ConversionError({
        message:
          "Automatic whisper.cpp setup is not available on this platform. Install via `brew install whisper-cpp` or set POSTKIT_WHISPER_PATH.",
      });
    }

    const installSpec = async (spec: WhisperArchiveSpec) => {
      const tempDir = await mkdtemp(join(tmpdir(), "postkit-whisper-"));
      const archivePath = join(tempDir, spec.archiveName);
      const extractDir = join(tempDir, "extracted");
      const runtimeDir = resolveWhisperRuntimeDir();
      try {
        await mkdir(extractDir, { recursive: true });
        await downloadToFile(
          spec.url,
          archivePath,
          spec.archiveName,
          spec.expectedSize,
          onProgress,
        );
        onProgress?.({ stage: "extracting", message: "Extracting whisper.cpp runtime..." });
        await extractWhisperArchive(archivePath, extractDir);

        const found = await findFileRecursive(extractDir, whisperBinaryName());
        if (!found) {
          throw new Error(`Archive did not contain ${whisperBinaryName()}`);
        }
        const sourceDir = dirname(found);
        const runtimeParent = dirname(runtimeDir);
        await mkdir(runtimeParent, { recursive: true });
        const stagingDir = join(runtimeParent, `.runtime.staging-${Date.now()}`);
        try {
          await cp(sourceDir, stagingDir, { recursive: true, verbatimSymlinks: true });
          const stagedBin = join(stagingDir, whisperBinaryName());
          if (process.platform !== "win32") {
            await chmod(stagedBin, 0o755).catch(() => {});
          }
          if (!(await isRunnableWhisper(stagedBin))) {
            throw new Error(
              `Downloaded ${whisperBinaryName()} failed to run (--help check failed)`,
            );
          }
          await rm(runtimeDir, { recursive: true, force: true });
          await rename(stagingDir, runtimeDir);
        } catch (err) {
          await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
          throw err;
        }

        onProgress?.({ stage: "ready", message: "whisper.cpp is ready", percent: 100 });
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    };

    yield* Effect.tryPromise({
      try: async () => {
        const useVulkan = Boolean(vulkanSpec) && (await detectHostVulkanGpu());
        if (useVulkan && vulkanSpec) {
          try {
            await installSpec(vulkanSpec);
            return;
          } catch (err) {
            if (!cpuSpec) throw err;
            onProgress?.({
              stage: "downloading",
              message: "Vulkan runtime unavailable, downloading CPU runtime...",
              percent: 0,
            });
          }
        }
        if (!cpuSpec) {
          throw new Error("No compatible whisper.cpp runtime archive available.");
        }
        await installSpec(cpuSpec);
      },
      catch: (cause) =>
        new ConversionError({
          message: cause instanceof Error ? cause.message : "Failed setting up whisper.cpp",
          cause,
        }),
    });

    return yield* getTranscribeStatus();
  });

/**
 * Downloads a curated GGML Whisper model into PostKit's managed whisper models directory.
 */
export const downloadWhisperModel = (
  modelId: WhisperModelId,
  onProgress?: (progress: InstallProgress) => void,
): Effect.Effect<TranscribeStatus, ConversionError> =>
  Effect.gen(function* () {
    const spec = WHISPER_MODELS.find((m) => m.id === modelId);
    if (!spec) {
      return yield* new ConversionError({ message: `Unknown Whisper model: ${modelId}` });
    }

    const destPath = join(resolveWhisperModelsDir(), spec.fileName);
    const alreadyExists = yield* Effect.promise(() =>
      fileExistsWithSize(destPath, Math.min(1024 * 1024, spec.sizeBytes)),
    );
    if (alreadyExists) {
      return yield* getTranscribeStatus();
    }

    yield* Effect.tryPromise({
      try: async () => {
        await downloadToFile(spec.url, destPath, spec.fileName, spec.sizeBytes, onProgress);
        onProgress?.({ stage: "ready", message: `${spec.label} downloaded`, percent: 100 });
      },
      catch: (cause) =>
        new ConversionError({
          message:
            cause instanceof Error ? cause.message : `Failed downloading model ${spec.label}`,
          cause,
        }),
    });

    return yield* getTranscribeStatus();
  });

/**
 * Deletes a downloaded GGML Whisper model from PostKit's managed whisper models directory.
 */
export const deleteWhisperModel = (
  modelId: WhisperModelId,
): Effect.Effect<TranscribeStatus, ConversionError> =>
  Effect.gen(function* () {
    const spec = WHISPER_MODELS.find((m) => m.id === modelId);
    if (!spec) {
      return yield* new ConversionError({ message: `Unknown Whisper model: ${modelId}` });
    }

    const destPath = join(resolveWhisperModelsDir(), spec.fileName);
    yield* Effect.tryPromise({
      try: () => rm(destPath, { force: true }),
      catch: (cause) =>
        new ConversionError({
          message: cause instanceof Error ? cause.message : `Failed deleting model ${spec.label}`,
          cause,
        }),
    });

    return yield* getTranscribeStatus();
  });

/**
 * Removes the managed `whisper.cpp` runtime once all Whisper models have been deleted.
 */
export const uninstallWhisperBinary = (): Effect.Effect<TranscribeStatus, ConversionError> =>
  Effect.gen(function* () {
    const models = yield* Effect.promise(() => listWhisperModels());
    const installedCount = models.filter((m) => m.installed).length;
    if (installedCount > 0) {
      return yield* new ConversionError({
        message:
          installedCount === 1
            ? "Delete the downloaded Whisper model first before uninstalling whisper.cpp."
            : `Delete the ${installedCount} downloaded Whisper models first before uninstalling whisper.cpp.`,
      });
    }

    const runtimeDir = resolveWhisperRuntimeDir();
    yield* Effect.tryPromise({
      try: () => rm(runtimeDir, { recursive: true, force: true }),
      catch: (cause) =>
        new ConversionError({
          message: cause instanceof Error ? cause.message : "Failed uninstalling whisper.cpp",
          cause,
        }),
    });

    return yield* getTranscribeStatus();
  });

/**
 * Builds the static native `fusealign-cli` binary into PostKit's managed aligner runtime dir.
 */
export const ensureFuseAlignBinary = (
  onProgress?: (progress: InstallProgress) => void,
): Effect.Effect<TranscribeStatus, ConversionError> =>
  Effect.gen(function* () {
    const existing = yield* Effect.promise(() => resolveFuseAlignBinary());
    if (existing) {
      return yield* getTranscribeStatus();
    }

    if (!hasFuseAlignBuildTools()) {
      return yield* new ConversionError({
        message: "Building FuseAlign v2 requires git, cmake, and a C++ compiler (g++/clang++).",
      });
    }

    yield* Effect.tryPromise({
      try: async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "postkit-fusealign-"));
        const repoDir = join(tempDir, "repo");
        const buildDir = join(tempDir, "build");
        try {
          onProgress?.({
            stage: "downloading",
            message: "Fetching FuseAlign v2 source...",
            percent: 15,
          });
          const cloneRes = await runProcess("git", [
            "clone",
            "--depth",
            "1",
            "--recurse-submodules",
            "--shallow-submodules",
            FUSEALIGN_REPO_URL,
            repoDir,
          ]);
          if (cloneRes.exitCode !== 0) {
            throw new Error(
              cloneRes.stderr.trim().split(/\r?\n/).slice(-4).join("\n") ||
                "Failed cloning fusealign-multilingual repository",
            );
          }

          onProgress?.({
            stage: "extracting",
            message: "Configuring FuseAlign v2 build...",
            percent: 35,
          });
          const configRes = await runProcess("cmake", [
            "-B",
            buildDir,
            "-S",
            join(repoDir, "ggml"),
            "-DCMAKE_BUILD_TYPE=Release",
            "-DBUILD_SHARED_LIBS=OFF",
          ]);
          if (configRes.exitCode !== 0) {
            throw new Error(
              configRes.stderr.trim().split(/\r?\n/).slice(-4).join("\n") ||
                "CMake configure failed for FuseAlign v2",
            );
          }

          onProgress?.({
            stage: "extracting",
            message: "Compiling fusealign-cli...",
            percent: 60,
          });
          const jobs = String(Math.max(1, Math.min(8, cpus().length)));
          const buildRes = await runProcess("cmake", [
            "--build",
            buildDir,
            "--target",
            "fusealign-cli",
            "-j",
            jobs,
          ]);
          if (buildRes.exitCode !== 0) {
            throw new Error(
              buildRes.stderr.trim().split(/\r?\n/).slice(-4).join("\n") ||
                "CMake build failed for fusealign-cli",
            );
          }

          onProgress?.({
            stage: "verifying-binaries",
            message: "Installing fusealign-cli...",
            percent: 90,
          });
          const found = await findFileRecursive(buildDir, fuseAlignBinaryName());
          if (!found) {
            throw new Error(`Build did not produce ${fuseAlignBinaryName()}`);
          }

          const runtimeDir = resolveAlignerRuntimeDir();
          const runtimeParent = dirname(runtimeDir);
          await mkdir(runtimeParent, { recursive: true });
          const stagingDir = join(runtimeParent, `.runtime.staging-${Date.now()}`);
          try {
            await mkdir(stagingDir, { recursive: true });
            const stagedBin = join(stagingDir, fuseAlignBinaryName());
            await cp(found, stagedBin);
            if (process.platform !== "win32") {
              await chmod(stagedBin, 0o755).catch(() => {});
            }
            if (!(await isRunnableFuseAlign(stagedBin))) {
              throw new Error(`Built ${fuseAlignBinaryName()} failed verification`);
            }
            await rm(runtimeDir, { recursive: true, force: true });
            await rename(stagingDir, runtimeDir);
          } catch (err) {
            await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
            throw err;
          }

          onProgress?.({ stage: "ready", message: "FuseAlign CLI is ready", percent: 100 });
        } finally {
          await rm(tempDir, { recursive: true, force: true }).catch(() => {});
        }
      },
      catch: (cause) =>
        new ConversionError({
          message: cause instanceof Error ? cause.message : "Failed building FuseAlign v2 CLI",
          cause,
        }),
    });

    return yield* getTranscribeStatus();
  });

/**
 * Downloads the FuseAlign v2 quantized GGUF forced aligner model used by Precise sync.
 */
export const downloadAlignerModel = (
  onProgress?: (progress: InstallProgress) => void,
): Effect.Effect<TranscribeStatus, ConversionError> =>
  Effect.gen(function* () {
    const alignerDir = resolveAlignerDir();
    const destPath = join(alignerDir, FUSEALIGN_FILE_NAME);
    const exists = yield* Effect.promise(() =>
      fileExistsWithSize(destPath, Math.min(1024 * 1024, FUSEALIGN_SIZE_BYTES)),
    );
    if (exists) {
      return yield* getTranscribeStatus();
    }

    yield* Effect.tryPromise({
      try: async () => {
        await downloadToFile(
          FUSEALIGN_URL,
          destPath,
          FUSEALIGN_FILE_NAME,
          FUSEALIGN_SIZE_BYTES,
          onProgress,
        );
        await rm(join(alignerDir, "mms-300m-1130-forced-aligner-int8.onnx"), {
          force: true,
        }).catch(() => {});
        onProgress?.({ stage: "ready", message: `${FUSEALIGN_LABEL} downloaded`, percent: 100 });
      },
      catch: (cause) =>
        new ConversionError({
          message: cause instanceof Error ? cause.message : `Failed downloading ${FUSEALIGN_LABEL}`,
          cause,
        }),
    });

    return yield* getTranscribeStatus();
  });

/**
 * Deletes the downloaded FuseAlign v2 GGUF model from disk (keeps the compiled CLI binary).
 */
export const deleteAlignerModel = (): Effect.Effect<TranscribeStatus, ConversionError> =>
  Effect.gen(function* () {
    const destPath = join(resolveAlignerDir(), FUSEALIGN_FILE_NAME);
    yield* Effect.tryPromise({
      try: () => rm(destPath, { force: true }),
      catch: (cause) =>
        new ConversionError({
          message: cause instanceof Error ? cause.message : `Failed deleting ${FUSEALIGN_LABEL}`,
          cause,
        }),
    });

    return yield* getTranscribeStatus();
  });

/**
 * Builds FFmpeg arguments to extract ONLY the audio track as 16 kHz mono 16-bit PCM WAV.
 * Video frames, burned-in text, and subtitle streams are never read (`-vn -sn -dn`).
 */
export function buildExtractAudioForTranscribeArgs(
  inputPath: string,
  tempWavPath: string,
): string[] {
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
    "-ac",
    "1",
    "-ar",
    "16000",
    "-c:a",
    "pcm_s16le",
    tempWavPath,
  ];
}

function pad(value: number, width = 2): string {
  return String(Math.max(0, Math.floor(value))).padStart(width, "0");
}

/** Formats milliseconds as an SRT timestamp (`HH:MM:SS,mmm`). */
export function formatSrtTimestamp(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)},${pad(millis, 3)}`;
}

/** Formats milliseconds as a WebVTT timestamp (`HH:MM:SS.mmm`). */
export function formatVttTimestamp(ms: number): string {
  return formatSrtTimestamp(ms).replace(",", ".");
}

export function formatSrt(segments: readonly TranscriptSegment[]): string {
  return segments
    .map(
      (seg, idx) =>
        `${idx + 1}\n${formatSrtTimestamp(seg.startMs)} --> ${formatSrtTimestamp(seg.endMs)}\n${seg.text.trim()}`,
    )
    .join("\n\n")
    .concat(segments.length > 0 ? "\n" : "");
}

export function formatVtt(segments: readonly TranscriptSegment[]): string {
  const body = segments
    .map(
      (seg) =>
        `${formatVttTimestamp(seg.startMs)} --> ${formatVttTimestamp(seg.endMs)}\n${seg.text.trim()}`,
    )
    .join("\n\n");
  return body ? `WEBVTT\n\n${body}\n` : "WEBVTT\n";
}

export function formatTxt(segments: readonly TranscriptSegment[]): string {
  return segments
    .map((seg) => seg.text.trim())
    .filter(Boolean)
    .join(" ")
    .concat(segments.length > 0 ? "\n" : "");
}

const TRANSCRIPT_EXTENSIONS = new Set([".srt", ".vtt", ".txt", ".json"]);

export function isTranscriptFilePath(filePath: string): boolean {
  return TRANSCRIPT_EXTENSIONS.has(extname(filePath).toLowerCase());
}

function parseTimestampToMs(raw: string): number {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})$/.exec(raw.trim());
  if (!m) return -1;
  const hrs = Number(m[1] ?? 0);
  const mins = Number(m[2] ?? 0);
  const secs = Number(m[3] ?? 0);
  const ms = Number((m[4] ?? "0").padEnd(3, "0"));
  return hrs * 3_600_000 + mins * 60_000 + secs * 1000 + ms;
}

function parseCueTranscript(raw: string): TranscriptSegment[] {
  const blocks = raw
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/);
  const segments: TranscriptSegment[] = [];

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;
    if (lines[0] === "WEBVTT" || lines[0]?.startsWith("NOTE ")) continue;

    const timingIdx = lines.findIndex((l) => l.includes("-->"));
    if (timingIdx < 0) continue;

    const timingParts = lines[timingIdx]!.split("-->");
    if (timingParts.length < 2) continue;

    const startMs = parseTimestampToMs(timingParts[0]!);
    const endToken = timingParts[1]!.trim().split(/\s+/)[0] ?? "";
    const endMs = parseTimestampToMs(endToken);
    const text = lines
      .slice(timingIdx + 1)
      .join(" ")
      .trim();
    if (startMs < 0 || !text) continue;

    segments.push({ startMs, endMs: endMs >= startMs ? endMs : startMs, text });
  }

  return segments;
}

export function parseTranscriptFileContent(
  filePath: string,
  rawContent: string,
): ParsedTranscriptFile {
  const ext = extname(filePath).toLowerCase().slice(1);
  const fileName = basename(filePath);

  if (ext === "srt" || ext === "vtt") {
    const segments = parseCueTranscript(rawContent);
    const text = segments
      .map((s) => s.text)
      .join(" ")
      .trim();
    return {
      filePath,
      fileName,
      format: ext,
      segments,
      text,
    };
  }

  if (ext === "json") {
    const parsed = JSON.parse(rawContent) as {
      segments?: unknown;
      words?: unknown;
      text?: unknown;
      language?: unknown;
      captionMode?: unknown;
    };
    const segments: TranscriptSegment[] = Array.isArray(parsed.segments)
      ? parsed.segments
          .filter(
            (s): s is { startMs: number; endMs: number; text: string } =>
              Boolean(s) &&
              typeof s === "object" &&
              typeof (s as { startMs?: unknown }).startMs === "number" &&
              typeof (s as { endMs?: unknown }).endMs === "number" &&
              typeof (s as { text?: unknown }).text === "string",
          )
          .map((s) => ({ startMs: s.startMs, endMs: s.endMs, text: s.text }))
      : [];
    const words: TranscriptWord[] | undefined = Array.isArray(parsed.words)
      ? parsed.words
          .filter(
            (w): w is { word: string; startMs: number; endMs: number } =>
              Boolean(w) &&
              typeof w === "object" &&
              typeof (w as { word?: unknown }).word === "string" &&
              typeof (w as { startMs?: unknown }).startMs === "number" &&
              typeof (w as { endMs?: unknown }).endMs === "number",
          )
          .map((w) => ({ word: w.word, startMs: w.startMs, endMs: w.endMs }))
      : undefined;
    const text =
      typeof parsed.text === "string"
        ? parsed.text
        : segments
            .map((s) => s.text)
            .join(" ")
            .trim();
    const captionMode: CaptionMode | undefined =
      parsed.captionMode === "standard" ||
      parsed.captionMode === "short" ||
      parsed.captionMode === "word"
        ? parsed.captionMode
        : undefined;
    const language = typeof parsed.language === "string" ? parsed.language : undefined;

    return {
      filePath,
      fileName,
      format: "json",
      segments,
      words,
      captionMode,
      text,
      language,
    };
  }

  const text = rawContent.replace(/^\uFEFF/, "").trim();
  return {
    filePath,
    fileName,
    format: "txt",
    segments: text ? [{ startMs: 0, endMs: 0, text }] : [],
    text,
  };
}

export const readTranscriptFile = (
  filePath: string,
): Effect.Effect<ParsedTranscriptFile, ConversionError> =>
  Effect.tryPromise({
    try: async () => {
      const raw = await readFile(filePath, "utf8");
      return parseTranscriptFileContent(filePath, raw);
    },
    catch: (cause) =>
      new ConversionError({
        message:
          cause instanceof Error
            ? `Cannot read transcript: ${cause.message}`
            : "Cannot read transcript file",
        cause,
      }),
  });

interface WhisperJsonToken {
  text?: string;
  offsets?: { from?: number; to?: number };
  t_dtw?: number;
}

interface WhisperJsonFile {
  result?: { language?: string };
  transcription?: Array<{
    offsets?: { from?: number; to?: number };
    text?: string;
    tokens?: WhisperJsonToken[];
  }>;
}

function isSpecialWhisperToken(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length === 0 || (trimmed.startsWith("[_") && trimmed.endsWith("]"));
}

function isPunctuationOnly(raw: string): boolean {
  return /^[\p{P}\p{S}]+$/u.test(raw);
}

export function parseWhisperJsonOutput(rawJson: string): {
  segments: TranscriptSegment[];
  words: TranscriptWord[];
  text: string;
  language: string;
} {
  const parsed = JSON.parse(rawJson) as WhisperJsonFile;
  const segments: TranscriptSegment[] = [];
  const words: TranscriptWord[] = [];
  const dtwWordMeta: Array<{ hasDtw: boolean; lastDtwMs: number }> = [];

  for (const entry of parsed.transcription ?? []) {
    const text = (entry.text ?? "").trim();
    if (!text) continue;
    const segStartMs = Math.max(0, Math.round(entry.offsets?.from ?? 0));
    const segEndMs = Math.max(segStartMs, Math.round(entry.offsets?.to ?? segStartMs));
    segments.push({ startMs: segStartMs, endMs: segEndMs, text });

    if (Array.isArray(entry.tokens)) {
      let current: {
        word: string;
        startMs: number;
        endMs: number;
        hasDtw: boolean;
        lastDtwMs: number;
      } | null = null;
      const flush = () => {
        if (!current) return;
        const cleaned = current.word.trim();
        if (cleaned) {
          words.push({ word: cleaned, startMs: current.startMs, endMs: current.endMs });
          dtwWordMeta.push({ hasDtw: current.hasDtw, lastDtwMs: current.lastDtwMs });
        }
        current = null;
      };

      for (const tok of entry.tokens) {
        const rawText = tok.text ?? "";
        if (isSpecialWhisperToken(rawText)) continue;

        const hasDtw = typeof tok.t_dtw === "number" && tok.t_dtw >= 0;
        const dtwMs = hasDtw ? Math.max(0, Math.round(tok.t_dtw! * 10)) : -1;
        const startMs = hasDtw ? dtwMs : Math.max(0, Math.round(tok.offsets?.from ?? segStartMs));
        const endMs = Math.max(startMs, Math.round(tok.offsets?.to ?? startMs));

        const startsWithSpace = /^\s/.test(rawText);
        const piece = rawText.trim();
        if (!piece) continue;

        if (!current) {
          current = { word: piece, startMs, endMs, hasDtw, lastDtwMs: dtwMs };
        } else if (startsWithSpace && !isPunctuationOnly(piece)) {
          flush();
          current = { word: piece, startMs, endMs, hasDtw, lastDtwMs: dtwMs };
        } else {
          current.word += piece;
          current.endMs = Math.max(current.endMs, endMs);
          if (hasDtw) {
            current.hasDtw = true;
            current.lastDtwMs = Math.max(current.lastDtwMs, dtwMs);
          }
        }
      }
      flush();
    }
  }

  // Clamp word end times so DTW cues stay tight and never overlap the next word.
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const meta = dtwWordMeta[i]!;
    const next = words[i + 1];
    if (meta.hasDtw) {
      if (next && next.startMs > w.startMs) {
        const naturalEnd = Math.max(w.startMs + 250, meta.lastDtwMs + 200);
        words[i] = { ...w, endMs: Math.max(w.startMs + 40, Math.min(next.startMs, naturalEnd)) };
      } else {
        const lastEnd = meta.lastDtwMs > w.startMs ? meta.lastDtwMs : w.endMs;
        words[i] = { ...w, endMs: Math.max(w.startMs + 40, lastEnd) };
      }
    } else if (next && next.startMs > w.startMs && w.endMs > next.startMs) {
      words[i] = { ...w, endMs: Math.max(w.startMs + 40, next.startMs) };
    } else if (w.endMs <= w.startMs) {
      const fallbackEnd = next && next.startMs > w.startMs ? next.startMs : w.startMs + 120;
      words[i] = { ...w, endMs: fallbackEnd };
    }
  }

  const text = segments
    .map((s) => s.text)
    .join(" ")
    .trim();
  const language = parsed.result?.language ?? "auto";
  return { segments, words, text, language };
}

function buildStemBasePath(inputPath: string, outputDir: string): string {
  const base = basename(inputPath, extname(inputPath));
  return join(outputDir, base);
}

function killChild(proc: { exitCode: () => number | null; kill: (sig?: NodeJS.Signals) => void }) {
  if (proc.exitCode() !== null) return;
  if (process.platform === "win32") proc.kill();
  else proc.kill("SIGKILL");
}

/**
 * Extracts audio ONLY from a video or audio file via FFmpeg, runs `whisper-cli`,
 * and writes the requested transcript formats (`.srt`, `.vtt`, `.txt`, `.json`).
 */
export const transcribeMedia = (
  options: TranscribeOptions,
  onProgress?: (progress: TranscribeProgress) => void,
): Effect.Effect<TranscribeResult, ConversionError | ToolchainError, ToolchainService> =>
  Effect.scoped(
    Effect.gen(function* () {
      const startedAt = Date.now();
      const formats: TranscriptOutputFormat[] =
        options.formats.length > 0 ? [...new Set(options.formats)] : ["srt"];

      const modelSpec = WHISPER_MODELS.find((m) => m.id === options.modelId);
      if (!modelSpec) {
        return yield* new ConversionError({ message: `Unknown Whisper model: ${options.modelId}` });
      }

      const bin = yield* Effect.promise(() => resolveWhisperBinary());
      if (!bin) {
        return yield* new ConversionError({
          message: "whisper.cpp binary is not installed yet. Set it up in the Transcribe tab.",
        });
      }

      const modelPath = join(resolveWhisperModelsDir(), modelSpec.fileName);
      const hasModel = yield* Effect.promise(() =>
        fileExistsWithSize(modelPath, Math.min(1024 * 1024, modelSpec.sizeBytes)),
      );
      if (!hasModel) {
        return yield* new ConversionError({
          message: `Whisper model "${modelSpec.label}" is not downloaded yet.`,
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

      const toolchain = yield* ToolchainService;
      const { ffmpegPath } = yield* toolchain.ensure();

      const tempDir = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => mkdtemp(join(tmpdir(), "postkit-transcribe-")),
          catch: (cause) =>
            new ConversionError({
              message: "Cannot create temp directory for transcription",
              cause,
            }),
        }),
        (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true }).catch(() => {})),
      );

      const tempWavPath = join(tempDir, "audio.wav");
      const tempPrefix = join(tempDir, "transcript");
      const tempJsonPath = `${tempPrefix}.json`;

      // Stage 1: Extract audio track only (-vn -sn -dn).
      onProgress?.({
        stage: "extracting-audio",
        percent: 5,
        message: "Extracting audio track...",
      });

      const extractResult = yield* Effect.tryPromise({
        try: async (signal) => {
          const proc = spawnProcess(
            ffmpegPath,
            buildExtractAudioForTranscribeArgs(options.inputPath, tempWavPath),
            { stdout: "ignore", stderr: "pipe", signal },
          );
          const [stderr, exitCode] = await Promise.all([
            readStreamToString(proc.stderr),
            proc.exited,
          ]);
          return { stderr, exitCode };
        },
        catch: (cause) =>
          new ConversionError({
            message: "Failed extracting audio track with FFmpeg",
            cause,
          }),
      });

      if (extractResult.exitCode !== 0) {
        return yield* new ConversionError({
          message:
            extractResult.stderr.trim().split(/\r?\n/).slice(-4).join("\n") ||
            `FFmpeg audio extraction failed (exit ${extractResult.exitCode})`,
        });
      }

      // Stage 2: Resolve requested compute device and run whisper-cli on the 16 kHz mono WAV.
      const detected = yield* Effect.promise(() => detectWhisperBackends(bin.binaryPath));
      const requestedDevice: TranscribeDeviceId = options.device ?? "auto";
      const bestGpu = detected.hasVulkan
        ? "vulkan"
        : detected.hasMetal
          ? "metal"
          : detected.hasCuda
            ? "cuda"
            : null;

      let executionProvider = "cpu";
      let useGpu = false;
      let deviceWarning: string | undefined;
      if (requestedDevice === "cpu") {
        executionProvider = "cpu";
        useGpu = false;
      } else if (requestedDevice === "auto") {
        if (bestGpu) {
          executionProvider = bestGpu;
          useGpu = true;
        }
      } else {
        if (!bestGpu) {
          return yield* new ConversionError({
            message: "GPU acceleration isn't available yet. Switch Device to Auto or CPU.",
          });
        }
        executionProvider = bestGpu;
        useGpu = true;
      }

      // Precise sync uses FuseAlign v2 forced alignment in Stage 2.5 so whisper-cli keeps flash attention.
      const captionMode: CaptionMode = options.captionMode ?? "standard";

      const runWhisperAttempt = (attemptUseGpu: boolean, providerLabel: string) =>
        Effect.scoped(
          Effect.gen(function* () {
            onProgress?.({
              stage: "transcribing",
              percent: 12,
              message: `Running ${modelSpec.label} (${formatWhisperProviderShortLabel(providerLabel)})...`,
            });

            const whisperArgs = buildWhisperCliArgs({
              modelPath,
              wavPath: tempWavPath,
              outputPrefix: tempPrefix,
              language: modelSpec.forcedLanguage ?? (options.language || "auto"),
              translateToEnglish: modelSpec.supportsTranslation
                ? options.translateToEnglish
                : false,
              useGpu: attemptUseGpu,
              captionMode,
            });

            const whisperProc = yield* Effect.acquireRelease(
              Effect.try({
                try: () =>
                  spawnProcess(bin.binaryPath, whisperArgs, {
                    stdout: "pipe",
                    stderr: "pipe",
                  }),
                catch: (cause) =>
                  new ConversionError({ message: "Failed starting whisper-cli", cause }),
              }),
              (child) =>
                Effect.promise(async () => {
                  if (child.exitCode() === null) {
                    killChild(child);
                    await child.exited.catch(() => {});
                  }
                }),
            );

            let wasInterrupted = false;
            const stderrLines: string[] = [];

            const watchProgress = async (stream: NodeJS.ReadableStream | null) => {
              if (!stream) return;
              const decoder = new TextDecoder();
              let buffer = "";
              for await (const chunk of stream as AsyncIterable<Buffer>) {
                buffer += decoder.decode(chunk, { stream: true });
                const lines = buffer.split(/[\r\n]+/);
                buffer = lines.pop() ?? "";
                for (const line of lines) {
                  if (line.trim()) stderrLines.push(line.trim());
                  const match = /progress\s*=\s*(\d{1,3})%/i.exec(line);
                  if (match?.[1]) {
                    const rawPct = Math.min(100, Math.max(0, Number(match[1])));
                    const span = options.tightWordSync ? 75 : 83;
                    const mapped = Math.round((12 + rawPct * (span / 100)) * 10) / 10;
                    onProgress?.({
                      stage: "transcribing",
                      percent: mapped,
                      message: `Transcribing (${rawPct}%)...`,
                    });
                  }
                }
              }
            };

            const [, , exitCode] = yield* Effect.tryPromise({
              try: (signal) => {
                const onAbort = () => {
                  wasInterrupted = true;
                  killChild(whisperProc);
                };
                if (signal.aborted) onAbort();
                else signal.addEventListener("abort", onAbort, { once: true });

                return Promise.all([
                  watchProgress(whisperProc.stderr),
                  readStreamToString(whisperProc.stdout),
                  whisperProc.exited,
                ]).finally(() => {
                  signal.removeEventListener("abort", onAbort);
                });
              },
              catch: (cause) =>
                new ConversionError({ message: "Error running whisper-cli", cause }),
            });

            return { wasInterrupted, exitCode: exitCode ?? 1, stderrLines };
          }),
        );

      let attempt = yield* runWhisperAttempt(useGpu, executionProvider);
      if (attempt.wasInterrupted) {
        return yield* Effect.interrupt;
      }

      if (attempt.exitCode !== 0 && requestedDevice === "auto" && useGpu) {
        executionProvider = "cpu";
        useGpu = false;
        deviceWarning = "GPU acceleration failed; fell back to CPU.";
        attempt = yield* runWhisperAttempt(false, executionProvider);
        if (attempt.wasInterrupted) {
          return yield* Effect.interrupt;
        }
      }

      if (attempt.exitCode !== 0) {
        return yield* new ConversionError({
          message:
            attempt.stderrLines.slice(-5).join("\n") ||
            `whisper-cli exited with code ${attempt.exitCode}`,
        });
      }

      // Parse Whisper JSON output before optional forced alignment.
      const rawJson = yield* Effect.tryPromise({
        try: () => readFile(tempJsonPath, "utf8"),
        catch: (cause) =>
          new ConversionError({
            message: "whisper-cli finished but did not produce JSON transcript output",
            cause,
          }),
      });

      const parsed = yield* Effect.try({
        try: () => parseWhisperJsonOutput(rawJson),
        catch: (cause) =>
          new ConversionError({ message: "Failed parsing whisper JSON output", cause }),
      });

      // Stage 2.5: Optional FuseAlign v2 forced alignment for frame-accurate word timestamps.
      let finalWords = parsed.words;
      let usedAlignment = false;
      if (options.tightWordSync && parsed.words.length > 0) {
        const aligner = yield* Effect.promise(() => getAlignerInfo());
        if (!aligner.binaryReady || !aligner.binaryPath) {
          return yield* new ConversionError({
            message: `${FUSEALIGN_LABEL} CLI is not installed yet. Install it to use Precise sync.`,
          });
        }
        if (!aligner.installed) {
          return yield* new ConversionError({
            message: `${FUSEALIGN_LABEL} model is not downloaded yet. Download it to use Precise sync.`,
          });
        }
        const binaryPath = aligner.binaryPath;
        onProgress?.({
          stage: "aligning",
          percent: 88,
          message: "Aligning word timestamps...",
        });
        const alignedWords = yield* Effect.tryPromise({
          try: (signal) =>
            alignWordsWithFuseAlign({
              binaryPath,
              modelPath: aligner.filePath,
              wavPath: tempWavPath,
              tempDir,
              words: parsed.words,
              durationSeconds: media.durationSeconds,
              signal,
            }),
          catch: (cause) =>
            new ConversionError({
              message:
                cause instanceof Error
                  ? `Word alignment failed: ${cause.message}`
                  : "Word alignment failed",
              cause,
            }),
        });
        if (alignedWords.length > 0) {
          finalWords = alignedWords;
          usedAlignment = true;
        }
      }

      // Stage 3: Write requested output formats atomically.
      onProgress?.({ stage: "writing", percent: 97, message: "Saving transcript files..." });

      const rawExportSegments: TranscriptSegment[] =
        captionMode === "word" && finalWords.length > 0
          ? finalWords.map((w) => ({ startMs: w.startMs, endMs: w.endMs, text: w.word }))
          : captionMode === "short" && usedAlignment && finalWords.length > 0
            ? groupWordsIntoShortSegments(finalWords, 24)
            : parsed.segments;

      const exportSegments = options.gapless
        ? makeTimingsGapless(rawExportSegments)
        : rawExportSegments;
      const exportWords = options.gapless ? makeTimingsGapless(finalWords) : finalWords;

      yield* Effect.tryPromise({
        try: () => mkdir(options.outputDir, { recursive: true }),
        catch: (cause) =>
          new ConversionError({
            message: `Cannot create output directory: ${options.outputDir}`,
            cause,
          }),
      });

      // Oriserve Hinglish models require `-l en` internally; report "hinglish" in outputs/UI.
      const resolvedLanguage = modelSpec.languages === "hinglish" ? "hinglish" : parsed.language;

      const stemBase = buildStemBasePath(options.inputPath, options.outputDir);
      const outputPaths: Partial<Record<TranscriptOutputFormat, string>> = {};

      for (const fmt of formats) {
        const outPath = `${stemBase}.${fmt}`;
        const content =
          fmt === "srt"
            ? formatSrt(exportSegments)
            : fmt === "vtt"
              ? formatVtt(exportSegments)
              : fmt === "txt"
                ? formatTxt(parsed.segments)
                : `${JSON.stringify(
                    {
                      inputPath: options.inputPath,
                      modelId: options.modelId,
                      language: resolvedLanguage,
                      captionMode,
                      text: parsed.text,
                      segments: exportSegments,
                      words: exportWords,
                    },
                    null,
                    2,
                  )}\n`;

        yield* Effect.tryPromise({
          try: async () => {
            const tmpFile = `${outPath}.postkit-tmp-${Date.now()}`;
            await writeFile(tmpFile, content, "utf8");
            await rename(tmpFile, outPath);
          },
          catch: (cause) => new ConversionError({ message: `Failed writing ${outPath}`, cause }),
        });

        outputPaths[fmt] = outPath;
      }

      return {
        inputPath: options.inputPath,
        outputPaths,
        segments: exportSegments,
        words: exportWords,
        captionMode,
        text: parsed.text,
        language: resolvedLanguage,
        durationMs: Date.now() - startedAt,
        modelId: options.modelId,
        executionProvider,
        ...(deviceWarning ? { deviceWarning } : {}),
      };
    }),
  );

export interface BatchTranscribeCallbacks {
  readonly onItemStart?: (itemId: string) => void;
  readonly onItemProgress?: (itemId: string, progress: TranscribeProgress) => void;
  readonly onItemComplete?: (itemId: string, result: TranscribeResult) => void;
  readonly onItemError?: (itemId: string, message: string) => void;
}

/**
 * Transcribes multiple audio/video files sequentially (keeps VRAM usage predictable).
 */
export const transcribeBatchMedia = (
  options: BatchTranscribeOptions,
  callbacks: BatchTranscribeCallbacks = {},
): Effect.Effect<BatchTranscribeResult, ToolchainError, ToolchainService> =>
  Effect.gen(function* () {
    const startedAt = Date.now();
    const results = yield* Effect.forEach(
      options.items,
      (item) => {
        callbacks.onItemStart?.(item.id);
        return transcribeMedia(item, (progress) => {
          callbacks.onItemProgress?.(item.id, progress);
        }).pipe(
          Effect.result,
          Effect.map((outcome): TranscribeBatchItemResult => {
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
