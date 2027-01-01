import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { cpus, homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { Context, Effect, Layer, Schedule } from "effect";

import { ToolchainError } from "./errors.js";
import { runProcess, runProcessExitCode, which } from "./process.js";
import type {
  HardwareBackend,
  HardwareEncoderInfo,
  HardwareVendor,
  InstallProgress,
  ToolchainPaths,
  ToolchainStatus,
} from "./types.js";

interface ArchiveSpec {
  readonly url: string;
  readonly archiveName: string;
  readonly sha256?: string;
  readonly checksumsUrl?: string;
  readonly checksumFileName?: string;
  readonly expectedSize?: number;
}

const FFMPEG_BUILDS_BASE_URL =
  "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest";
const FFMPEG_BUILDS_CHECKSUMS_URL = `${FFMPEG_BUILDS_BASE_URL}/checksums.sha256`;

const FFMPEG_MANIFEST: Record<string, readonly ArchiveSpec[]> = {
  "linux-x64": [
    {
      url: `${FFMPEG_BUILDS_BASE_URL}/ffmpeg-n9.1-latest-linux64-gpl-9.1.tar.xz`,
      archiveName: "ffmpeg-linux64.tar.xz",
      checksumsUrl: FFMPEG_BUILDS_CHECKSUMS_URL,
      checksumFileName: "ffmpeg-n9.1-latest-linux64-gpl-9.1.tar.xz",
    },
  ],
  "linux-arm64": [
    {
      url: `${FFMPEG_BUILDS_BASE_URL}/ffmpeg-n9.1-latest-linuxarm64-gpl-9.1.tar.xz`,
      archiveName: "ffmpeg-linuxarm64.tar.xz",
      checksumsUrl: FFMPEG_BUILDS_CHECKSUMS_URL,
      checksumFileName: "ffmpeg-n9.1-latest-linuxarm64-gpl-9.1.tar.xz",
    },
  ],
  "win32-x64": [
    {
      url: `${FFMPEG_BUILDS_BASE_URL}/ffmpeg-n9.1-latest-win64-gpl-9.1.zip`,
      archiveName: "ffmpeg-win64.zip",
      checksumsUrl: FFMPEG_BUILDS_CHECKSUMS_URL,
      checksumFileName: "ffmpeg-n9.1-latest-win64-gpl-9.1.zip",
    },
  ],
  "win32-arm64": [
    {
      url: `${FFMPEG_BUILDS_BASE_URL}/ffmpeg-n9.1-latest-winarm64-gpl-9.1.zip`,
      archiveName: "ffmpeg-winarm64.zip",
      checksumsUrl: FFMPEG_BUILDS_CHECKSUMS_URL,
      checksumFileName: "ffmpeg-n9.1-latest-winarm64-gpl-9.1.zip",
    },
  ],
  "darwin-x64": [
    {
      url: "https://evermeet.cx/ffmpeg/ffmpeg-9.1.zip",
      archiveName: "ffmpeg-macos.zip",
      expectedSize: 26555632,
    },
    {
      url: "https://evermeet.cx/ffmpeg/ffprobe-9.1.zip",
      archiveName: "ffprobe-macos.zip",
      expectedSize: 26451133,
    },
  ],
  "darwin-arm64": [
    {
      url: "https://evermeet.cx/ffmpeg/ffmpeg-9.1.zip",
      archiveName: "ffmpeg-macos.zip",
      expectedSize: 26555632,
    },
    {
      url: "https://evermeet.cx/ffmpeg/ffprobe-9.1.zip",
      archiveName: "ffprobe-macos.zip",
      expectedSize: 26451133,
    },
  ],
};

function binaryName(base: "ffmpeg" | "ffprobe"): string {
  return process.platform === "win32" ? `${base}.exe` : base;
}

/**
 * Returns the default app-agnostic FFmpeg binary directory, honoring `POSTKIT_BIN_DIR`
 * for CI/CD caching and tests.
 * - Linux / macOS: `~/.local/bin`
 * - Windows: `%LOCALAPPDATA%\\ffmpeg\\bin`
 */
export function resolveManagedBinDir(): string {
  const override = process.env["POSTKIT_BIN_DIR"]?.trim();
  if (override) return override;

  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"] || join(homedir(), "AppData", "Local");
    return join(localAppData, "ffmpeg", "bin");
  }
  return join(homedir(), ".local", "bin");
}

async function isRunnableBinary(filePath: string, timeoutMs = 3000): Promise<boolean> {
  if (!filePath) return false;
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    return (await runProcessExitCode(filePath, ["-version"], { timeoutMs })) === 0;
  } catch {
    return false;
  }
}

async function ensureDirectoryWritable(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true });
  const probeFile = join(dirPath, `.postkit-write-test-${process.pid}-${Date.now()}`);
  await writeFile(probeFile, "", "utf8");
  await rm(probeFile, { force: true }).catch(() => {});
}

/**
 * Validates that an explicit `ffmpeg` and `ffprobe` pair exists and passes `-version`.
 */
export const validateToolchainPaths = (
  ffmpegPath: string,
  ffprobePath: string,
): Effect.Effect<ToolchainPaths | null> =>
  Effect.promise(async () => {
    const [okFfmpeg, okFfprobe] = await Promise.all([
      isRunnableBinary(ffmpegPath),
      isRunnableBinary(ffprobePath),
    ]);
    if (!okFfmpeg || !okFfprobe) return null;
    return { ffmpegPath, ffprobePath, source: "env" as const };
  });

/**
 * Validates a user-selected `ffmpeg` executable or directory containing `ffmpeg` and `ffprobe`.
 */
export const validateToolchainSelection = (
  selectedPath: string,
): Effect.Effect<ToolchainPaths, ToolchainError> =>
  Effect.tryPromise({
    try: async () => {
      const trimmed = selectedPath.trim();
      if (!trimmed) {
        throw new ToolchainError({
          reason: "not-found",
          message: "No FFmpeg path was selected.",
        });
      }

      const ffmpegBin = binaryName("ffmpeg");
      const ffprobeBin = binaryName("ffprobe");

      const info = await stat(trimmed).catch(() => null);
      if (!info) {
        throw new ToolchainError({
          reason: "not-found",
          message: `Path does not exist: ${trimmed}`,
        });
      }

      let ffmpegPath: string;
      let ffprobePath: string;

      if (info.isDirectory()) {
        ffmpegPath = join(trimmed, ffmpegBin);
        ffprobePath = join(trimmed, ffprobeBin);
      } else if (info.isFile()) {
        ffmpegPath = trimmed;
        ffprobePath = join(dirname(trimmed), ffprobeBin);
      } else {
        throw new ToolchainError({
          reason: "verify-failed",
          message: "Selected path must be the ffmpeg executable or a folder containing it.",
        });
      }

      const ffmpegStat = await stat(ffmpegPath).catch(() => null);
      if (!ffmpegStat?.isFile()) {
        throw new ToolchainError({
          reason: "not-found",
          message: `Could not find ${ffmpegBin} in ${dirname(ffmpegPath)}.`,
        });
      }

      const ffprobeStat = await stat(ffprobePath).catch(() => null);
      if (!ffprobeStat?.isFile()) {
        throw new ToolchainError({
          reason: "not-found",
          message: `Found ${ffmpegBin}, but ${ffprobeBin} is missing in ${dirname(ffmpegPath)}.`,
        });
      }

      const [okFfmpeg, okFfprobe] = await Promise.all([
        isRunnableBinary(ffmpegPath),
        isRunnableBinary(ffprobePath),
      ]);

      if (!okFfmpeg) {
        throw new ToolchainError({
          reason: "verify-failed",
          message: `Selected ${ffmpegBin} failed to run (-version check failed).`,
        });
      }
      if (!okFfprobe) {
        throw new ToolchainError({
          reason: "verify-failed",
          message: `Found ${ffprobeBin} beside ${ffmpegBin}, but it failed to run (-version check failed).`,
        });
      }

      return { ffmpegPath, ffprobePath, source: "env" as const };
    },
    catch: (err) =>
      err instanceof ToolchainError
        ? err
        : new ToolchainError({
            reason: "verify-failed",
            message: err instanceof Error ? err.message : String(err),
            cause: err,
          }),
  });

async function findBinaryRecursive(dir: string, targetName: string): Promise<string | null> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isFile() && entry.name === targetName) {
      return fullPath;
    }
    if (entry.isDirectory()) {
      const nested = await findBinaryRecursive(fullPath, targetName);
      if (nested) return nested;
    }
  }
  return null;
}

async function extractArchive(archivePath: string, destDir: string): Promise<void> {
  if (process.platform === "win32" && !archivePath.endsWith(".tar.xz")) {
    const systemTar = join(process.env["SystemRoot"] || "C:\\Windows", "System32", "tar.exe");
    try {
      const tarResult = await runProcess(systemTar, ["-xf", archivePath, "-C", destDir]);
      if (tarResult.exitCode === 0) {
        return;
      }
    } catch {
      // Fall back to PowerShell .NET ZipFile extraction below.
    }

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
      throw new ToolchainError({
        reason: "extract-failed",
        message: `Failed to extract ${basename(archivePath)}: ${psResult.stderr.trim() || `exit ${psResult.exitCode}`}`,
      });
    }
    return;
  }

  let command: string;
  let args: string[];
  if (archivePath.endsWith(".tar.xz")) {
    command = "tar";
    args = ["-xJf", archivePath, "-C", destDir];
  } else if (which("unzip")) {
    command = "unzip";
    args = ["-q", "-o", archivePath, "-d", destDir];
  } else {
    command = "tar";
    args = ["-xf", archivePath, "-C", destDir];
  }

  const result = await runProcess(command, args);
  if (result.exitCode !== 0) {
    throw new ToolchainError({
      reason: "extract-failed",
      message: `Failed to extract ${basename(archivePath)}: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
    });
  }
}

async function downloadFileWithProgress(
  spec: ArchiveSpec,
  destPath: string,
  onProgress?: (progress: InstallProgress) => void,
): Promise<void> {
  const headers: Record<string, string> = {
    "User-Agent": "postkit-ffmpeg-installer",
  };
  const ghToken = process.env["GITHUB_TOKEN"]?.trim();
  if (ghToken && spec.url.includes("github.com")) {
    headers["Authorization"] = `Bearer ${ghToken}`;
  }

  const response = await fetch(spec.url, { headers, redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new ToolchainError({
      reason: "download-failed",
      message: `Download failed (${response.status} ${response.statusText}) for ${spec.url}`,
    });
  }

  const totalBytes = Number(response.headers.get("content-length")) || spec.expectedSize || 0;
  const hasher = createHash("sha256");
  const fileHandle = await open(destPath, "w");
  const reader = response.body.getReader();

  let received = 0;
  let lastReportPercent = -1;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        hasher.update(value);
        let offset = 0;
        while (offset < value.byteLength) {
          const { bytesWritten } = await fileHandle.write(value, offset, value.byteLength - offset);
          offset += bytesWritten;
        }
        received += value.byteLength;
        if (totalBytes > 0) {
          const percent = Math.min(99, Math.round((received / totalBytes) * 100));
          if (percent !== lastReportPercent) {
            lastReportPercent = percent;
            onProgress?.({
              stage: "downloading",
              message: `Downloading ${spec.archiveName} (${percent}%)`,
              percent,
            });
          }
        }
      }
    }
  } catch (cause) {
    await fileHandle.close().catch(() => {});
    throw new ToolchainError({
      reason: "download-failed",
      message: `Interrupted while downloading ${spec.archiveName}`,
      cause,
    });
  }
  await fileHandle.close();

  onProgress?.({
    stage: "verifying",
    message: `Verifying ${spec.archiveName}...`,
  });

  const expectedSha256 =
    spec.sha256 ??
    (spec.checksumsUrl && spec.checksumFileName
      ? await fetchExpectedSha256(spec.checksumsUrl, spec.checksumFileName, headers)
      : undefined);

  if (expectedSha256) {
    const actual = hasher.digest("hex");
    if (actual !== expectedSha256) {
      throw new ToolchainError({
        reason: "checksum-mismatch",
        message: `SHA-256 mismatch for ${spec.archiveName}: expected ${expectedSha256}, got ${actual}`,
      });
    }
  } else if (spec.expectedSize && received !== spec.expectedSize) {
    throw new ToolchainError({
      reason: "checksum-mismatch",
      message: `Size mismatch for ${spec.archiveName}: expected ${spec.expectedSize} bytes, got ${received}`,
    });
  }
}

async function fetchExpectedSha256(
  checksumsUrl: string,
  fileName: string,
  headers: Record<string, string>,
): Promise<string> {
  const response = await fetch(checksumsUrl, { headers, redirect: "follow" });
  if (!response.ok) {
    throw new ToolchainError({
      reason: "download-failed",
      message: `Failed to fetch checksums (${response.status} ${response.statusText}) from ${checksumsUrl}`,
    });
  }
  const text = await response.text();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim());
    if (match?.[2] === fileName) {
      return match[1]!.toLowerCase();
    }
  }
  throw new ToolchainError({
    reason: "checksum-mismatch",
    message: `SHA-256 entry for ${fileName} not found in ${checksumsUrl}`,
  });
}

const libplaceboCache = new Map<string, { key: string; value: boolean }>();
const hwEncodersCache = new Map<string, { key: string; value: HardwareEncoderInfo[] }>();
const gpuNameByVendorCache = new Map<string, string | null>();
let inFlightStatus: { key: string; promise: Promise<ToolchainStatus> } | null = null;

async function getProbeFingerprint(ffmpegPath: string): Promise<string | null> {
  try {
    const [binStat, renderNodes] = await Promise.all([stat(ffmpegPath), findVaapiRenderNodes()]);
    return `${binStat.mtimeMs}:${binStat.size}:${renderNodes.join(",")}`;
  } catch {
    return null;
  }
}

function clearProbeCachesForPath(ffmpegPath: string): void {
  libplaceboCache.delete(ffmpegPath);
  hwEncodersCache.delete(ffmpegPath);
}

interface DiskProbeCache {
  readonly ffmpegPath: string;
  readonly ffmpegMtimeMs: number;
  readonly ffmpegSize: number;
  readonly renderNodes: string[];
  readonly hasLibplacebo: boolean;
  readonly hardwareEncoders: HardwareEncoderInfo[];
  readonly gpuName: string | null;
}

function resolveProbeCachePath(): string {
  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"] || join(homedir(), "AppData", "Local");
    return join(localAppData, "postkit", "Cache", "toolchain-probe.json");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Caches", "postkit", "toolchain-probe.json");
  }
  const xdgCache = process.env["XDG_CACHE_HOME"] || join(homedir(), ".cache");
  return join(xdgCache, "postkit", "toolchain-probe.json");
}

async function readDiskProbeCache(ffmpegPath: string): Promise<DiskProbeCache | null> {
  if (process.env["POSTKIT_DISABLE_PROBE_CACHE"] === "1") {
    clearProbeCachesForPath(ffmpegPath);
    return null;
  }
  try {
    const [raw, binStat, renderNodes] = await Promise.all([
      readFile(resolveProbeCachePath(), "utf8"),
      stat(ffmpegPath),
      findVaapiRenderNodes(),
    ]);
    const parsed = JSON.parse(raw) as DiskProbeCache;
    if (
      parsed.ffmpegPath !== ffmpegPath ||
      parsed.ffmpegMtimeMs !== binStat.mtimeMs ||
      parsed.ffmpegSize !== binStat.size ||
      JSON.stringify(parsed.renderNodes) !== JSON.stringify(renderNodes)
    ) {
      clearProbeCachesForPath(ffmpegPath);
      return null;
    }
    const key = `${binStat.mtimeMs}:${binStat.size}:${renderNodes.join(",")}`;
    libplaceboCache.set(ffmpegPath, { key, value: parsed.hasLibplacebo });
    hwEncodersCache.set(ffmpegPath, { key, value: parsed.hardwareEncoders });
    return parsed;
  } catch {
    clearProbeCachesForPath(ffmpegPath);
    return null;
  }
}

async function writeDiskProbeCache(entry: {
  ffmpegPath: string;
  hasLibplacebo: boolean;
  hardwareEncoders: HardwareEncoderInfo[];
  gpuName: string | null;
}): Promise<void> {
  if (process.env["POSTKIT_DISABLE_PROBE_CACHE"] === "1") return;
  try {
    const cachePath = resolveProbeCachePath();
    const [binStat, renderNodes] = await Promise.all([
      stat(entry.ffmpegPath),
      findVaapiRenderNodes(),
      mkdir(dirname(cachePath), { recursive: true }),
    ]);
    const payload: DiskProbeCache = {
      ffmpegPath: entry.ffmpegPath,
      ffmpegMtimeMs: binStat.mtimeMs,
      ffmpegSize: binStat.size,
      renderNodes,
      hasLibplacebo: entry.hasLibplacebo,
      hardwareEncoders: entry.hardwareEncoders,
      gpuName: entry.gpuName,
    };
    await writeFile(cachePath, JSON.stringify(payload), "utf8");
  } catch {
    // non-fatal cache write error
  }
}

function cleanDeviceName(raw: string): string {
  return raw
    .replace(/\(R\)|\(TM\)|\(C\)/gi, "")
    .replace(/^\d+(?:th|st|nd|rd)\s+Gen\s+/i, "")
    .replace(/\bGeForce\s+/i, "")
    .replace(/\s+Laptop GPU$/i, "")
    .replace(/\s+CPU\s*@.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function getCpuDisplayName(): string {
  const raw = cpus()[0]?.model?.trim();
  return raw ? cleanDeviceName(raw) : "CPU";
}

async function runCommandText(cmd: string[]): Promise<string | null> {
  try {
    const [command, ...args] = cmd;
    if (!command) return null;
    const result = await runProcess(command, args, {
      captureStdout: true,
      captureStderr: false,
      timeoutMs: 5000,
    });
    return result.exitCode === 0 ? result.stdout.trim() : null;
  } catch {
    return null;
  }
}

async function detectGpuNameForVendor(vendor: HardwareVendor | null): Promise<string | null> {
  if (!vendor) return null;
  const cacheKey = vendor;
  if (gpuNameByVendorCache.has(cacheKey)) {
    return gpuNameByVendorCache.get(cacheKey) ?? null;
  }

  let detected: string | null = null;

  if (vendor === "NVIDIA") {
    const smi = await runCommandText(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"]);
    const first = smi?.split(/\r?\n/)[0]?.trim();
    if (first) detected = cleanDeviceName(first);
  }

  if (!detected && process.platform === "linux") {
    const lspci = await runCommandText(["lspci"]);
    if (lspci) {
      const lines = lspci
        .split(/\r?\n/)
        .filter((l) => /VGA compatible controller|3D controller|Display controller/i.test(l));
      const vendorRegex =
        vendor === "NVIDIA"
          ? /nvidia/i
          : vendor === "Intel"
            ? /intel/i
            : vendor === "AMD"
              ? /amd|ati|radeon/i
              : null;
      const target = (vendorRegex ? lines.find((l) => vendorRegex.test(l)) : lines[0]) ?? lines[0];
      if (target) {
        const bracketed = /\[([^\]]+)\]/.exec(target)?.[1];
        if (bracketed) {
          detected = cleanDeviceName(
            vendor !== "GPU" && !bracketed.toLowerCase().includes(vendor.toLowerCase())
              ? `${vendor} ${bracketed}`
              : bracketed,
          );
        }
      }
    }
  } else if (!detected && process.platform === "darwin") {
    const profiler = await runCommandText(["system_profiler", "SPDisplaysDataType"]);
    const match = profiler?.match(/Chipset Model:\s*(.+)/i)?.[1]?.trim();
    if (match) detected = cleanDeviceName(match);
  } else if (!detected && process.platform === "win32") {
    const ps = await runCommandText([
      "powershell",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name)",
    ]);
    const lines = (
      ps
        ?.split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean) ?? []
    ).filter((l) => !/microsoft basic display/i.test(l));
    const vendorRegex =
      vendor === "NVIDIA"
        ? /nvidia/i
        : vendor === "Intel"
          ? /intel/i
          : vendor === "AMD"
            ? /amd|ati|radeon/i
            : null;
    const matched = (vendorRegex ? lines.find((l) => vendorRegex.test(l)) : undefined) ?? lines[0];
    if (matched) detected = cleanDeviceName(matched);
  }

  gpuNameByVendorCache.set(cacheKey, detected);
  return detected;
}

async function resolveVaapiVendor(renderNode: string): Promise<HardwareVendor> {
  try {
    const nodeName = basename(renderNode);
    const vendorHex = (await readFile(`/sys/class/drm/${nodeName}/device/vendor`, "utf8"))
      .trim()
      .toLowerCase();
    if (vendorHex === "0x8086") return "Intel";
    if (vendorHex === "0x1002") return "AMD";
    if (vendorHex === "0x10de") return "NVIDIA";
  } catch {
    // ignore sysfs read errors
  }
  return "GPU";
}

async function probeSingleEncoder(
  ffmpegPath: string,
  encoderName: string,
  vaapiDevice?: string,
): Promise<boolean> {
  try {
    const args = vaapiDevice
      ? [
          ffmpegPath,
          "-v",
          "error",
          "-vaapi_device",
          vaapiDevice,
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=256x256:d=0.04",
          "-vf",
          "format=nv12,hwupload",
          "-c:v",
          encoderName,
          "-f",
          "null",
          "-",
        ]
      : [
          ffmpegPath,
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=256x256:d=0.04",
          "-pix_fmt",
          "yuv420p",
          "-c:v",
          encoderName,
          "-f",
          "null",
          "-",
        ];

    return (await runProcessExitCode(args[0]!, args.slice(1), { timeoutMs: 5000 })) === 0;
  } catch {
    return false;
  }
}

async function listAvailableEncoders(ffmpegPath: string): Promise<Set<string>> {
  try {
    const result = await runProcess(ffmpegPath, ["-hide_banner", "-encoders"], {
      captureStdout: true,
      captureStderr: false,
      timeoutMs: 5000,
    });
    if (result.exitCode !== 0) return new Set();
    const names = new Set<string>();
    for (const line of result.stdout.split(/\r?\n/)) {
      const match = /^\s*V\S*\s+(\S+)/.exec(line);
      if (match?.[1]) names.add(match[1]);
    }
    return names;
  } catch {
    return new Set();
  }
}

async function findVaapiRenderNodes(): Promise<string[]> {
  if (process.platform !== "linux") return [];
  try {
    const entries = await readdir("/dev/dri");
    return entries
      .filter((name) => name.startsWith("renderD"))
      .sort()
      .map((name) => join("/dev/dri", name));
  } catch {
    return [];
  }
}

/**
 * Probes all working GPU hardware video encoder backends (NVENC, VideoToolbox, QSV, VAAPI, AMF)
 * on the current host, deduplicating by vendor and caching per `ffmpegPath`.
 */
export const detectHardwareEncoders = (ffmpegPath: string): Effect.Effect<HardwareEncoderInfo[]> =>
  Effect.promise(async () => {
    const fingerprint = await getProbeFingerprint(ffmpegPath);
    const cached = hwEncodersCache.get(ffmpegPath);
    if (cached && fingerprint !== null && cached.key === fingerprint) return cached.value;

    const available = await listAvailableEncoders(ffmpegPath);
    const backends: readonly {
      readonly backend: HardwareBackend;
      readonly vendor?: HardwareVendor;
      readonly h264: string;
      readonly h265: string;
      readonly platforms: readonly NodeJS.Platform[];
    }[] = [
      {
        backend: "nvenc",
        vendor: "NVIDIA",
        h264: "h264_nvenc",
        h265: "hevc_nvenc",
        platforms: ["linux", "win32"],
      },
      {
        backend: "videotoolbox",
        vendor: "Apple",
        h264: "h264_videotoolbox",
        h265: "hevc_videotoolbox",
        platforms: ["darwin"],
      },
      {
        backend: "qsv",
        vendor: "Intel",
        h264: "h264_qsv",
        h265: "hevc_qsv",
        platforms: ["linux", "win32"],
      },
      {
        backend: "vaapi",
        h264: "h264_vaapi",
        h265: "hevc_vaapi",
        platforms: ["linux"],
      },
      {
        backend: "amf",
        vendor: "AMD",
        h264: "h264_amf",
        h265: "hevc_amf",
        platforms: ["linux", "win32"],
      },
    ];

    const renderNodes = await findVaapiRenderNodes();
    const probeJobs: Array<Promise<HardwareEncoderInfo | null>> = [];

    for (const candidate of backends) {
      if (!candidate.platforms.includes(process.platform)) continue;
      const has264 = available.has(candidate.h264);
      const has265 = available.has(candidate.h265);
      if (!has264 && !has265) continue;

      if (candidate.backend === "vaapi") {
        for (const node of renderNodes) {
          probeJobs.push(
            (async () => {
              const vendor = await resolveVaapiVendor(node);
              const [ok264, ok265] = await Promise.all([
                has264 ? probeSingleEncoder(ffmpegPath, candidate.h264, node) : false,
                has265 ? probeSingleEncoder(ffmpegPath, candidate.h265, node) : false,
              ]);
              if (!ok264 && !ok265) return null;
              return {
                vendor,
                backend: "vaapi" as const,
                h264: ok264 ? candidate.h264 : null,
                h265: ok265 ? candidate.h265 : null,
                vaapiDevice: node,
                gpuName: await detectGpuNameForVendor(vendor),
              };
            })(),
          );
        }
        continue;
      }

      const vendor = candidate.vendor ?? "GPU";
      probeJobs.push(
        (async () => {
          const [ok264, ok265] = await Promise.all([
            has264 ? probeSingleEncoder(ffmpegPath, candidate.h264) : false,
            has265 ? probeSingleEncoder(ffmpegPath, candidate.h265) : false,
          ]);
          if (!ok264 && !ok265) return null;
          return {
            vendor,
            backend: candidate.backend,
            h264: ok264 ? candidate.h264 : null,
            h265: ok265 ? candidate.h265 : null,
            gpuName: await detectGpuNameForVendor(vendor),
          };
        })(),
      );
    }

    const rawResults = await Promise.all(probeJobs);
    const detected: HardwareEncoderInfo[] = [];
    const seenKeys = new Set<string>();
    for (const info of rawResults) {
      if (!info) continue;
      const key = `${info.backend}:${info.vaapiDevice ?? ""}`;
      if (seenKeys.has(key)) continue;
      if (
        info.backend === "vaapi" &&
        detected.some(
          (kept) =>
            kept.vendor === info.vendor &&
            kept.backend !== "vaapi" &&
            (!info.h264 || Boolean(kept.h264)) &&
            (!info.h265 || Boolean(kept.h265)),
        )
      ) {
        continue;
      }
      seenKeys.add(key);
      detected.push(info);
    }

    if (fingerprint !== null) {
      hwEncodersCache.set(ffmpegPath, { key: fingerprint, value: detected });
    }
    return detected;
  });

/**
 * Probes whether `libplacebo` can initialize a Vulkan device on this host.
 */
export const checkLibplaceboSupport = (ffmpegPath: string): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    const fingerprint = await getProbeFingerprint(ffmpegPath);
    const cached = libplaceboCache.get(ffmpegPath);
    if (cached && fingerprint !== null && cached.key === fingerprint) return cached.value;

    try {
      const ok =
        (await runProcessExitCode(
          ffmpegPath,
          [
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=16x16:d=0.04",
            "-vf",
            "libplacebo=format=yuv420p",
            "-f",
            "null",
            "-",
          ],
          { timeoutMs: 5000 },
        )) === 0;
      if (fingerprint !== null) {
        libplaceboCache.set(ffmpegPath, { key: fingerprint, value: ok });
      }
      return ok;
    } catch {
      if (fingerprint !== null) {
        libplaceboCache.set(ffmpegPath, { key: fingerprint, value: false });
      }
      return false;
    }
  });

/**
 * Returns the legacy per-app PostKit binary directory used before switching to
 * the app-agnostic default location.
 */
export function resolveLegacyManagedBinDir(): string {
  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"] || join(homedir(), "AppData", "Local");
    return join(localAppData, "postkit", "bin");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "postkit", "bin");
  }
  const xdgData = process.env["XDG_DATA_HOME"] || join(homedir(), ".local", "share");
  return join(xdgData, "postkit", "bin");
}

/**
 * Deletes legacy per-app `ffmpeg` and `ffprobe` binaries from `resolveLegacyManagedBinDir()`
 * (and removes the `bin` folder if empty). Skips deleting any file that matches the active paths.
 */
export const cleanupLegacyManagedBinDir = (activePaths?: {
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
}): Effect.Effect<void> =>
  Effect.promise(async () => {
    const legacyDir = resolveLegacyManagedBinDir();
    const resolvedActiveFfmpeg = activePaths?.ffmpegPath
      ? resolve(activePaths.ffmpegPath)
      : undefined;
    const resolvedActiveFfprobe = activePaths?.ffprobePath
      ? resolve(activePaths.ffprobePath)
      : undefined;

    for (const file of [
      join(legacyDir, binaryName("ffmpeg")),
      join(legacyDir, binaryName("ffprobe")),
      join(legacyDir, `.${binaryName("ffmpeg")}.staging`),
      join(legacyDir, `.${binaryName("ffprobe")}.staging`),
    ]) {
      const resolvedFile = resolve(file);
      if (resolvedFile === resolvedActiveFfmpeg || resolvedFile === resolvedActiveFfprobe) {
        continue;
      }
      await rm(file, { force: true }).catch(() => {});
    }

    await rmdir(legacyDir).catch(() => {});
  });

/**
 * Resolves existing `ffmpeg` and `ffprobe` binaries without downloading.
 * Order: explicit env paths -> `POSTKIT_BIN_DIR` (if set) -> `PATH` -> default user bin dir.
 */
export const resolveExistingToolchain = (): Effect.Effect<ToolchainPaths | null, ToolchainError> =>
  Effect.gen(function* () {
    const envFfmpeg = process.env["POSTKIT_FFMPEG_PATH"]?.trim();
    const envFfprobe = process.env["POSTKIT_FFPROBE_PATH"]?.trim();

    if (envFfmpeg || envFfprobe) {
      const ffmpegPath = envFfmpeg ?? which("ffmpeg") ?? "";
      const ffprobePath = envFfprobe ?? which("ffprobe") ?? "";
      const [okFfmpeg, okFfprobe] = yield* Effect.promise(() =>
        Promise.all([isRunnableBinary(ffmpegPath), isRunnableBinary(ffprobePath)]),
      );
      if (!okFfmpeg || !okFfprobe) {
        return yield* new ToolchainError({
          reason: "not-found",
          message: `Configured POSTKIT_FFMPEG_PATH / POSTKIT_FFPROBE_PATH binaries are missing or invalid.`,
        });
      }
      return { ffmpegPath, ffprobePath, source: "env" as const };
    }

    const checkDir = (dir: string) =>
      Effect.gen(function* () {
        const candidateFfmpeg = join(dir, binaryName("ffmpeg"));
        const candidateFfprobe = join(dir, binaryName("ffprobe"));
        const [okFfmpeg, okFfprobe] = yield* Effect.promise(() =>
          Promise.all([isRunnableBinary(candidateFfmpeg), isRunnableBinary(candidateFfprobe)]),
        );
        if (okFfmpeg && okFfprobe) {
          return {
            ffmpegPath: candidateFfmpeg,
            ffprobePath: candidateFfprobe,
            source: "managed" as const,
          };
        }
        return null;
      });

    const checkPath = Effect.gen(function* () {
      if (process.env["POSTKIT_FORCE_MANAGED_FFMPEG"] === "1") return null;
      const sysFfmpeg = which("ffmpeg");
      const sysFfprobe = which("ffprobe");
      if (sysFfmpeg && sysFfprobe) {
        const [okSysFfmpeg, okSysFfprobe] = yield* Effect.promise(() =>
          Promise.all([isRunnableBinary(sysFfmpeg), isRunnableBinary(sysFfprobe)]),
        );
        if (okSysFfmpeg && okSysFfprobe) {
          return {
            ffmpegPath: sysFfmpeg,
            ffprobePath: sysFfprobe,
            source: "path" as const,
          };
        }
      }
      return null;
    });

    if (process.env["POSTKIT_BIN_DIR"]?.trim()) {
      return (yield* checkDir(resolveManagedBinDir())) ?? (yield* checkPath);
    }

    return (yield* checkPath) ?? (yield* checkDir(resolveManagedBinDir()));
  });

/**
 * Downloads, verifies, and atomically installs `ffmpeg` and `ffprobe` into `targetDir`
 * (or `resolveManagedBinDir()` when omitted).
 */
export const installToolchain = (
  onProgress?: (progress: InstallProgress) => void,
  targetDirOverride?: string,
): Effect.Effect<ToolchainPaths, ToolchainError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const platformKey = `${process.platform}-${process.arch}`;
      const specs = FFMPEG_MANIFEST[platformKey];
      if (!specs) {
        return yield* new ToolchainError({
          reason: "unsupported-platform",
          message: `No prebuilt FFmpeg manifest for platform ${platformKey}. Set POSTKIT_FFMPEG_PATH and POSTKIT_FFPROBE_PATH instead.`,
        });
      }

      const targetDir = targetDirOverride?.trim() || resolveManagedBinDir();
      yield* Effect.tryPromise({
        try: () => ensureDirectoryWritable(targetDir),
        catch: (cause) =>
          new ToolchainError({
            reason: "extract-failed",
            message: `Cannot write to folder ${targetDir}. Choose a writable folder and try again.`,
            cause,
          }),
      });

      const workDir = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => mkdtemp(join(tmpdir(), "postkit-ffmpeg-")),
          catch: (cause) =>
            new ToolchainError({
              reason: "extract-failed",
              message: "Failed to create temporary installation directory",
              cause,
            }),
        }),
        (dir) =>
          Effect.promise(() =>
            rm(dir, {
              recursive: true,
              force: true,
              maxRetries: 3,
              retryDelay: 50,
            }).catch(() => {}),
          ),
      );

      const extractDir = join(workDir, "extracted");
      yield* Effect.tryPromise({
        try: () => mkdir(extractDir, { recursive: true }),
        catch: (cause) =>
          new ToolchainError({
            reason: "extract-failed",
            message: "Failed to create extraction directory",
            cause,
          }),
      });

      for (const spec of specs) {
        const archivePath = join(workDir, spec.archiveName);
        onProgress?.({
          stage: "downloading",
          message: `Downloading ${spec.archiveName}...`,
          percent: 0,
        });

        yield* Effect.tryPromise({
          try: () => downloadFileWithProgress(spec, archivePath, onProgress),
          catch: (err) =>
            err instanceof ToolchainError
              ? err
              : new ToolchainError({
                  reason: "download-failed",
                  message: String(err),
                  cause: err,
                }),
        }).pipe(
          Effect.retry({
            schedule: Schedule.exponential("500 millis"),
            times: 2,
            while: (err) =>
              err.reason !== "checksum-mismatch" &&
              err.reason !== "not-found" &&
              !/\(404\s/.test(err.message),
          }),
        );

        onProgress?.({
          stage: "extracting",
          message: `Extracting ${spec.archiveName}...`,
        });

        yield* Effect.tryPromise({
          try: () => extractArchive(archivePath, extractDir),
          catch: (err) =>
            err instanceof ToolchainError
              ? err
              : new ToolchainError({
                  reason: "extract-failed",
                  message: String(err),
                  cause: err,
                }),
        });
      }

      onProgress?.({
        stage: "verifying-binaries",
        message: "Verifying ffmpeg and ffprobe...",
      });

      const ffmpegBin = binaryName("ffmpeg");
      const ffprobeBin = binaryName("ffprobe");
      const [foundFfmpeg, foundFfprobe] = yield* Effect.tryPromise({
        try: () =>
          Promise.all([
            findBinaryRecursive(extractDir, ffmpegBin),
            findBinaryRecursive(extractDir, ffprobeBin),
          ]),
        catch: (cause) =>
          new ToolchainError({
            reason: "extract-failed",
            message: "Failed scanning extracted archive",
            cause,
          }),
      });

      if (!foundFfmpeg || !foundFfprobe) {
        return yield* new ToolchainError({
          reason: "extract-failed",
          message: "Downloaded archive did not contain both ffmpeg and ffprobe",
        });
      }

      if (process.platform !== "win32") {
        yield* Effect.tryPromise({
          try: () => Promise.all([chmod(foundFfmpeg, 0o755), chmod(foundFfprobe, 0o755)]),
          catch: (cause) =>
            new ToolchainError({
              reason: "verify-failed",
              message: "Failed setting executable permissions",
              cause,
            }),
        });
      }

      const [okFfmpeg, okFfprobe] = yield* Effect.promise(() =>
        // First execution of downloaded binaries (e.g. under Rosetta 2 or AV scanning) can exceed 3s.
        Promise.all([
          isRunnableBinary(foundFfmpeg, 15_000),
          isRunnableBinary(foundFfprobe, 15_000),
        ]),
      );
      if (!okFfmpeg || !okFfprobe) {
        return yield* new ToolchainError({
          reason: "verify-failed",
          message: "Extracted ffmpeg/ffprobe failed '-version' smoke check",
        });
      }

      const destFfmpeg = join(targetDir, ffmpegBin);
      const destFfprobe = join(targetDir, ffprobeBin);
      const stageFfmpeg = join(targetDir, `.${ffmpegBin}.staging`);
      const stageFfprobe = join(targetDir, `.${ffprobeBin}.staging`);

      yield* Effect.tryPromise({
        try: async () => {
          try {
            await copyFile(foundFfmpeg, stageFfmpeg);
            await copyFile(foundFfprobe, stageFfprobe);
            if (process.platform !== "win32") {
              await chmod(stageFfmpeg, 0o755);
              await chmod(stageFfprobe, 0o755);
            }
            await rename(stageFfmpeg, destFfmpeg);
            await rename(stageFfprobe, destFfprobe);
          } catch (err) {
            await Promise.all([
              rm(stageFfmpeg, { force: true }).catch(() => {}),
              rm(stageFfprobe, { force: true }).catch(() => {}),
            ]);
            throw err;
          }
        },
        catch: (cause) =>
          new ToolchainError({
            reason: "extract-failed",
            message: `Failed moving binaries into ${targetDir}`,
            cause,
          }),
      });

      onProgress?.({
        stage: "ready",
        message: "FFmpeg and FFprobe are ready",
        percent: 100,
      });

      return {
        ffmpegPath: destFfmpeg,
        ffprobePath: destFfprobe,
        source: "managed" as const,
      };
    }),
  );

const inFlightInstalls = new Map<string, Promise<ToolchainPaths>>();

export interface EnsureToolchainOptions {
  readonly targetDir?: string;
}

function normalizeInstallKey(dirPath: string): string {
  const resolved = resolve(dirPath);
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

function resolveInstallTargetDir(selectedDir: string): string {
  const normalized = selectedDir.trim();
  if (basename(normalized).toLowerCase() === "ffmpeg") {
    return normalized;
  }
  return join(normalized, "ffmpeg");
}

/**
 * Ensures `ffmpeg` and `ffprobe` are available, downloading if missing.
 * When `options.targetDir` is provided, creates an `ffmpeg` subdirectory inside it
 * (unless the selected folder is already named `ffmpeg`), checks it first, and installs there.
 * Deduplicates concurrent calls per normalized target directory within the same process.
 */
export const ensureToolchain = (
  onProgress?: (progress: InstallProgress) => void,
  options?: EnsureToolchainOptions,
): Effect.Effect<ToolchainPaths, ToolchainError> =>
  Effect.gen(function* () {
    onProgress?.({
      stage: "checking",
      message: "Checking FFmpeg availability...",
    });

    const targetDir = options?.targetDir?.trim()
      ? resolveInstallTargetDir(options.targetDir)
      : undefined;
    if (targetDir) {
      const targetFfmpeg = join(targetDir, binaryName("ffmpeg"));
      const targetFfprobe = join(targetDir, binaryName("ffprobe"));
      const existingInTarget = yield* validateToolchainPaths(targetFfmpeg, targetFfprobe);
      if (existingInTarget) {
        onProgress?.({
          stage: "ready",
          message: "FFmpeg ready",
          percent: 100,
        });
        return { ...existingInTarget, source: "managed" as const };
      }
    } else {
      const existing = yield* resolveExistingToolchain();
      if (existing) {
        onProgress?.({
          stage: "ready",
          message: `FFmpeg ready (${existing.source})`,
          percent: 100,
        });
        return existing;
      }
    }

    const installKey = normalizeInstallKey(targetDir ?? resolveManagedBinDir());
    let installPromise = inFlightInstalls.get(installKey);
    if (!installPromise) {
      installPromise = Effect.runPromise(installToolchain(onProgress, targetDir)).finally(() => {
        if (inFlightInstalls.get(installKey) === installPromise) {
          inFlightInstalls.delete(installKey);
        }
      });
      inFlightInstalls.set(installKey, installPromise);
    }

    return yield* Effect.tryPromise({
      try: () => installPromise!,
      catch: (err) =>
        err instanceof ToolchainError
          ? err
          : new ToolchainError({
              reason: "download-failed",
              message: err instanceof Error ? err.message : String(err),
              cause: err,
            }),
    });
  });

/**
 * Returns full toolchain status without triggering a download.
 * Uses a validated disk cache so subsequent launches resolve in a few milliseconds.
 */
export const getToolchainStatus = (): Effect.Effect<ToolchainStatus> =>
  Effect.promise(() => {
    const envKey = [
      process.env["POSTKIT_FFMPEG_PATH"] ?? "",
      process.env["POSTKIT_FFPROBE_PATH"] ?? "",
      process.env["POSTKIT_BIN_DIR"] ?? "",
      process.env["POSTKIT_FORCE_MANAGED_FFMPEG"] ?? "",
    ].join("|");

    if (!inFlightStatus || inFlightStatus.key !== envKey) {
      const currentKey = envKey;
      const promise = Effect.runPromise(
        Effect.gen(function* () {
          const managedBinDir = resolveManagedBinDir();
          const existing = yield* resolveExistingToolchain();

          if (!existing) {
            return {
              ready: false,
              hasLibplacebo: false,
              hardwareEncoders: [],
              gpuName: null,
              cpuName: getCpuDisplayName(),
              managedBinDir,
            };
          }

          const cached = yield* Effect.promise(() => readDiskProbeCache(existing.ffmpegPath));
          if (cached) {
            return {
              ready: true,
              source: existing.source,
              ffmpegPath: existing.ffmpegPath,
              ffprobePath: existing.ffprobePath,
              hasLibplacebo: cached.hasLibplacebo,
              hardwareEncoders: cached.hardwareEncoders,
              gpuName: cached.gpuName,
              cpuName: getCpuDisplayName(),
              managedBinDir,
            };
          }

          const [hasLibplacebo, hardwareEncoders] = yield* Effect.all([
            checkLibplaceboSupport(existing.ffmpegPath),
            detectHardwareEncoders(existing.ffmpegPath),
          ]);
          const gpuName =
            hardwareEncoders[0]?.gpuName ??
            (hasLibplacebo ? yield* Effect.promise(() => detectGpuNameForVendor("GPU")) : null);

          yield* Effect.promise(() =>
            writeDiskProbeCache({
              ffmpegPath: existing.ffmpegPath,
              hasLibplacebo,
              hardwareEncoders,
              gpuName,
            }),
          );

          return {
            ready: true,
            source: existing.source,
            ffmpegPath: existing.ffmpegPath,
            ffprobePath: existing.ffprobePath,
            hasLibplacebo,
            hardwareEncoders,
            gpuName,
            cpuName: getCpuDisplayName(),
            managedBinDir,
          };
        }).pipe(
          Effect.catch((err) =>
            Effect.succeed({
              ready: false,
              hasLibplacebo: false,
              hardwareEncoders: [],
              gpuName: null,
              cpuName: getCpuDisplayName(),
              managedBinDir: resolveManagedBinDir(),
              error: err.message,
            }),
          ),
        ),
      ).finally(() => {
        if (inFlightStatus?.promise === promise) {
          inFlightStatus = null;
        }
      });
      inFlightStatus = { key: currentKey, promise };
    }
    return inFlightStatus.promise;
  });

export interface ToolchainServiceShape {
  readonly ensure: (
    onProgress?: (progress: InstallProgress) => void,
  ) => Effect.Effect<ToolchainPaths, ToolchainError>;
  readonly status: () => Effect.Effect<ToolchainStatus>;
  readonly supportsLibplacebo: (ffmpegPath: string) => Effect.Effect<boolean>;
  readonly detectHardwareEncoders: (ffmpegPath: string) => Effect.Effect<HardwareEncoderInfo[]>;
}

export class ToolchainService extends Context.Service<ToolchainService, ToolchainServiceShape>()(
  "@postkit/media/ToolchainService",
) {}

const liveToolchain = {
  status: getToolchainStatus,
  supportsLibplacebo: checkLibplaceboSupport,
  detectHardwareEncoders,
};

// A desktop job provides this layer once. Share validation between its probes,
// encoders and parallel items, then recheck the configured paths on the next job.
export const ToolchainLive = Layer.effect(
  ToolchainService,
  Effect.gen(function* () {
    const checked = yield* Effect.cached(ensureToolchain());
    return {
      ...liveToolchain,
      ensure: (onProgress) => (onProgress ? ensureToolchain(onProgress) : checked),
    } satisfies ToolchainServiceShape;
  }),
);

/** All steps of one workflow share the binaries verified at the start of the run. */
export const toolchainForRun = (paths: ToolchainPaths) =>
  Layer.succeed(ToolchainService, { ...liveToolchain, ensure: () => Effect.succeed(paths) });
