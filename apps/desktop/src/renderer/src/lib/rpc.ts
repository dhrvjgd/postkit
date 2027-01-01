import type {
  DesktopPlatform,
  PostkitEventName,
  PostkitEventPayload,
  PostkitRequestName,
  PostkitRequestParams,
  PostkitResponse,
} from "@postkit/media/rpc";

export const isDesktopRuntime = typeof window !== "undefined" && Boolean(window.postkit);

export const desktopPlatform: DesktopPlatform | null = isDesktopRuntime
  ? window.postkit.platform
  : null;

type RequestArgs<K extends PostkitRequestName> =
  PostkitRequestParams<K> extends undefined ? [] : [params: PostkitRequestParams<K>];

type DesktopRpc = {
  [K in PostkitRequestName]: (...args: RequestArgs<K>) => Promise<PostkitResponse<K>>;
};

const REQUEST_NAMES: readonly PostkitRequestName[] = [
  "getWorkflows",
  "saveWorkflow",
  "deleteWorkflow",
  "startWorkflow",
  "cancelWorkflow",
  "pickWavPreset",
  "getPremiereStatus",
  "setPremiereEnabled",
  "checkPremiereRelease",
  "openPremiereInstaller",
  "copyPremiereKey",
  "finishPremiereHandoff",
  "sendToPremiere",
  "getToolchainStatus",
  "ensureToolchain",
  "pickToolchainInstallDir",
  "pickExistingFfmpeg",
  "pickMediaFiles",
  "pickTranscribeFiles",
  "readTranscriptFile",
  "probeMediaFiles",
  "pickOutputFolder",
  "startBatchConversion",
  "cancelConversion",
  "getTranscribeStatus",
  "ensureWhisperBinary",
  "uninstallWhisperBinary",
  "downloadWhisperModel",
  "deleteWhisperModel",
  "ensureFuseAlignBinary",
  "downloadAlignerModel",
  "deleteAlignerModel",
  "startBatchTranscribe",
  "cancelTranscribe",
  "getVocalSeparatorStatus",
  "ensureBsRoformerBinary",
  "uninstallBsRoformerBinary",
  "downloadSeparationModel",
  "deleteSeparationModel",
  "startBatchSeparation",
  "cancelSeparation",
  "getAudioCleanupStatus",
  "ensureCrispAsrBinary",
  "downloadCleanupModel",
  "deleteCleanupModel",
  "cancelDownload",
  "uninstallCrispAsrBinary",
  "startBatchCleanup",
  "cancelCleanup",
  "revealFile",
  "openFile",
  "getStorageStatus",
  "deleteStoredModel",
  "getUpdateState",
  "downloadAndInstallUpdate",
];

export const desktopRpc = Object.fromEntries(
  REQUEST_NAMES.map((name) => [
    name,
    async (params?: unknown) => {
      if (!isDesktopRuntime) {
        throw new Error("Desktop runtime is unavailable.");
      }
      return window.postkit.request(name, params as never);
    },
  ]),
) as DesktopRpc;

export function onRpcMessage<K extends PostkitEventName>(
  event: K,
  handler: (payload: PostkitEventPayload<K>) => void,
): () => void {
  if (!isDesktopRuntime) {
    return () => {};
  }
  return window.postkit.on(event, handler);
}

export function getPathForFile(file: File): string | null {
  if (!isDesktopRuntime) return null;
  try {
    const resolved = window.postkit.getPathForFile(file);
    return resolved && resolved.trim().length > 0 ? resolved : null;
  } catch (err) {
    console.warn("webUtils.getPathForFile failed:", err);
    return null;
  }
}

/**
 * Parses a `text/uri-list` drag-and-drop payload into local filesystem paths.
 * Useful on Linux Wayland file managers where `dataTransfer.files` can be empty.
 */
export function parseUriListPaths(uriList: string): string[] {
  if (!uriList) return [];
  const results: string[] = [];
  for (const rawLine of uriList.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (!line.toLowerCase().startsWith("file://")) continue;
    try {
      const url = new URL(line);
      let decoded = decodeURIComponent(url.pathname);
      // Handle Windows file:///C:/path/to/file.mp4
      if (/^\/[A-Za-z]:\//.test(decoded)) {
        decoded = decoded.slice(1).replace(/\//g, "\\");
      } else if (url.hostname && url.hostname !== "localhost") {
        // UNC-style file://server/share/path
        decoded = `//${url.hostname}${decoded}`;
      }
      if (decoded.trim()) results.push(decoded);
    } catch {
      // Skip malformed URI entries.
    }
  }
  return results;
}

/**
 * Extracts dropped file paths using Electron's `webUtils.getPathForFile` first,
 * falling back to `text/uri-list` when `dataTransfer.files` is empty or unmapped.
 */
export function extractDroppedFilePaths(event: DragEvent): string[] {
  const dt = event.dataTransfer;
  if (!dt) return [];

  const fromFiles = Array.from(dt.files ?? [])
    .map((file) => getPathForFile(file))
    .filter((path): path is string => Boolean(path));

  if (fromFiles.length > 0) {
    return [...new Set(fromFiles)];
  }

  const uriList = dt.getData("text/uri-list") || dt.getData("text/plain");
  if (!uriList) return [];
  return [...new Set(parseUriListPaths(uriList))];
}
