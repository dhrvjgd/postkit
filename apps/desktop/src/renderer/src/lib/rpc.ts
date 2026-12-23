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

type RequestArgs<K extends PostkitRequestName> = PostkitRequestParams<K> extends undefined
  ? []
  : [params: PostkitRequestParams<K>];

type DesktopRpc = {
  [K in PostkitRequestName]: (...args: RequestArgs<K>) => Promise<PostkitResponse<K>>;
};

const REQUEST_NAMES: readonly PostkitRequestName[] = [
  "getToolchainStatus",
  "ensureToolchain",
  "pickInputFiles",
  "probeFiles",
  "pickOutputFolder",
  "startBatchConversion",
  "cancelConversion",
  "revealFile",
  "openFile",
  "getUpdateState",
  "checkForUpdate",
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
    return window.postkit.getPathForFile(file) || null;
  } catch {
    return null;
  }
}
