import type {
  DesktopPlatform,
  PostkitEventName,
  PostkitEventPayload,
  PostkitRequestName,
  PostkitRequestParams,
  PostkitResponse,
} from "@postkit/media/rpc";
import { POSTKIT_EVENT_CHANNEL, POSTKIT_REQUEST_CHANNEL } from "@postkit/media/rpc";
import { contextBridge, ipcRenderer, webUtils } from "electron";

function resolvePlatform(): DesktopPlatform {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

// All mounted tools share one IPC channel, including background workflow runs.
const subscriptions = new Map<PostkitEventName, Set<(payload: unknown) => void>>();
ipcRenderer.on(POSTKIT_EVENT_CHANNEL, (_event, name: PostkitEventName, payload: unknown) => {
  for (const listener of subscriptions.get(name) ?? []) {
    try {
      listener(payload);
    } catch (error) {
      console.error(`Error in PostKit "${name}" listener:`, error);
    }
  }
});

const postkitBridge = {
  platform: resolvePlatform(),
  request<K extends PostkitRequestName>(
    name: K,
    params: PostkitRequestParams<K>,
  ): Promise<PostkitResponse<K>> {
    return ipcRenderer.invoke(POSTKIT_REQUEST_CHANNEL, name, params) as Promise<PostkitResponse<K>>;
  },
  on<K extends PostkitEventName>(
    event: K,
    handler: (payload: PostkitEventPayload<K>) => void,
  ): () => void {
    const listeners = subscriptions.get(event) ?? new Set<(payload: unknown) => void>();
    subscriptions.set(event, listeners);
    const listener = (payload: unknown) => handler(payload as PostkitEventPayload<K>);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) subscriptions.delete(event);
    };
  },
  getPathForFile(file: Parameters<typeof webUtils.getPathForFile>[0]): string {
    return webUtils.getPathForFile(file);
  },
};

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld("postkit", postkitBridge);
  } catch (error) {
    console.error(error);
  }
} else {
  // @ts-expect-error (defined in index.d.ts)
  window.postkit = postkitBridge;
}

export type PostkitBridge = typeof postkitBridge;
