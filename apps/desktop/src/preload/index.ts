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
    const listener = (_event: Electron.IpcRendererEvent, name: string, payload: unknown) => {
      if (name === event) {
        handler(payload as PostkitEventPayload<K>);
      }
    };
    ipcRenderer.on(POSTKIT_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.removeListener(POSTKIT_EVENT_CHANNEL, listener);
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
