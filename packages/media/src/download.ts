import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { runProcess } from "./process.js";
import { DOWNLOAD_CANCELLED_MESSAGE } from "./rpc.js";
import type { InstallProgress } from "./types.js";

export function createDownloadAbortError(): DOMException {
  return new DOMException(DOWNLOAD_CANCELLED_MESSAGE, "AbortError");
}

export function isDownloadAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error && typeof error === "object") {
    const err = error as { name?: unknown; message?: unknown; cause?: unknown };
    if (err.name === "AbortError") return true;
    if (err.message === DOWNLOAD_CANCELLED_MESSAGE) return true;
    if (err.cause && err.cause !== error) return isDownloadAbortError(err.cause);
  }
  return false;
}

/** A pinned model must match the same size checked at download time.
 * This detects incomplete/wrong-size files, not same-size corruption. */
export async function hasExpectedFileSize(
  filePath: string,
  expectedSize: number,
): Promise<boolean> {
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) return false;
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size === expectedSize;
  } catch {
    return false;
  }
}

export async function downloadToFile(
  url: string,
  destPath: string,
  label: string,
  expectedSize: number,
  onProgress?: (progress: InstallProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw createDownloadAbortError();
  const headers: Record<string, string> = { "User-Agent": "postkit-media-installer" };
  const ghToken = process.env["GITHUB_TOKEN"]?.trim();
  if (ghToken && new URL(url).origin === "https://github.com") {
    headers["Authorization"] = `Bearer ${ghToken}`;
  }

  let response: Response;
  try {
    response = await fetch(url, { headers, redirect: "follow", signal });
  } catch (err) {
    if (signal?.aborted || isDownloadAbortError(err)) throw createDownloadAbortError();
    throw err;
  }
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (${response.status} ${response.statusText}) for ${label}`);
  }

  const totalBytes = Number(response.headers.get("content-length")) || expectedSize || 0;
  const tempPath = `${destPath}.part-${randomUUID()}`;
  let handle;
  const reader = response.body.getReader();

  let received = 0;
  let lastPercent = -1;

  try {
    await mkdir(dirname(destPath), { recursive: true });
    handle = await open(tempPath, "wx");
    while (true) {
      if (signal?.aborted) throw createDownloadAbortError();
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (signal?.aborted) throw createDownloadAbortError();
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
    if (signal?.aborted) throw createDownloadAbortError();
    onProgress?.({ stage: "verifying", message: `Verifying ${label}...` });
    if (expectedSize > 0 && received !== expectedSize) {
      throw new Error(
        `Size mismatch for ${label}: expected ${expectedSize} bytes, got ${received}`,
      );
    }
    if (signal?.aborted) throw createDownloadAbortError();
    await rename(tempPath, destPath);
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (handle) {
      await handle.close().catch(() => {});
      await rm(tempPath, { force: true }).catch(() => {});
    }
    if (signal?.aborted || isDownloadAbortError(err)) throw createDownloadAbortError();
    throw err;
  } finally {
    reader.releaseLock();
  }
}

export async function extractRuntimeArchive(
  archivePath: string,
  destDir: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw createDownloadAbortError();
  if (process.platform === "win32" && archivePath.endsWith(".zip")) {
    const systemTar = join(process.env["SystemRoot"] || "C:\\Windows", "System32", "tar.exe");
    const tarResult = await runProcess(systemTar, ["-xf", archivePath, "-C", destDir], {
      signal,
    }).catch(() => ({ exitCode: 1, stdout: "", stderr: "", signal: null }));
    if (signal?.aborted) throw createDownloadAbortError();
    if (tarResult.exitCode === 0) return;

    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      `[System.IO.Compression.ZipFile]::ExtractToDirectory('${archivePath.replace(/'/g, "''")}', '${destDir.replace(/'/g, "''")}')`,
    ].join("; ");
    const encoded = Buffer.from(psScript, "utf16le").toString("base64");
    const psResult = await runProcess(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { signal },
    );
    if (signal?.aborted) throw createDownloadAbortError();
    if (psResult.exitCode !== 0) {
      throw new Error(psResult.stderr.trim() || `Failed extracting ${basename(archivePath)}`);
    }
    return;
  }

  const zip = archivePath.endsWith(".zip");
  const result = await runProcess(
    zip ? "unzip" : "tar",
    zip ? ["-q", "-o", archivePath, "-d", destDir] : ["-xf", archivePath, "-C", destDir],
    { signal },
  );
  if (signal?.aborted) throw createDownloadAbortError();
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || `Failed extracting ${basename(archivePath)}`);
  }
}
