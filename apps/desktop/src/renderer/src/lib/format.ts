import { desktopPlatform } from "#lib/rpc.js";

export function normalizePathKey(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const isWindowsPath =
    desktopPlatform === "windows" || /^[A-Za-z]:\//.test(normalized) || filePath.includes("\\");
  return isWindowsPath ? normalized.toLowerCase() : normalized;
}

export function dirNameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash === 0) return filePath.slice(0, 1);
  if (lastSlash > 0) {
    const dir = filePath.slice(0, lastSlash);
    return /^[A-Za-z]:$/.test(dir) ? `${dir}\\` : dir;
  }
  return "";
}

function stemOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  const fileName = lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

export function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function formatModelLabel(label: string, sizeBytes: number): string {
  const size = formatBytes(sizeBytes);
  return label.endsWith(")") ? `${label.slice(0, -1)}, ${size})` : `${label} (${size})`;
}

export function formatDuration(seconds: number): string {
  if (!seconds || !Number.isFinite(seconds)) return "0:00";
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

export function formatTimestampMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const total = Math.floor(safe / 1000);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const millis = safe % 1000;
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return hrs > 0
    ? `${hrs}:${pad(mins)}:${pad(secs)}.${pad(millis, 3)}`
    : `${mins}:${pad(secs)}.${pad(millis, 3)}`;
}

export function formatBitrate(bps: number | null): string | null {
  if (!bps || !Number.isFinite(bps)) return null;
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

export function formatCapturedAt(raw: string | null): string | null {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(d);
}

export function formatAudioChannels(channels: number | null): string | null {
  if (!channels) return null;
  if (channels === 1) return "Mono";
  if (channels === 2) return "Stereo";
  if (channels === 6) return "5.1";
  if (channels === 8) return "7.1";
  return `${channels}ch`;
}

export function buildOutputPath(
  inputPath: string,
  suffix: string,
  ext: string,
  overrideDir: string | null = null,
): string {
  const origDir = dirNameOf(inputPath);
  const stem = stemOf(inputPath);
  const sep = inputPath.includes("\\") || overrideDir?.includes("\\") ? "\\" : "/";
  const rawDir = overrideDir ?? origDir;
  const targetDir =
    rawDir && rawDir !== "/" && !/^[A-Za-z]:[\\/]?$/.test(rawDir)
      ? rawDir.replace(/[\\/]+$/, "")
      : /^[A-Za-z]:$/.test(rawDir)
        ? `${rawDir}\\`
        : rawDir;
  const name = `${stem}${suffix}.${ext}`;
  if (!targetDir) return name;
  return targetDir.endsWith("\\") || targetDir.endsWith("/")
    ? `${targetDir}${name}`
    : `${targetDir}${sep}${name}`;
}

export function replaceExtension(filePath: string, ext: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  const lastDot = normalized.lastIndexOf(".");
  if (lastDot > lastSlash) {
    return `${filePath.slice(0, lastDot)}.${ext}`;
  }
  return `${filePath}.${ext}`;
}
