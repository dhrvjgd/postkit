import type {
  DesktopPlatform,
  PostkitEventName,
  PostkitEventPayload,
  PostkitRequestName,
  PostkitRequestParams,
  PostkitResponse,
} from "@postkit/media/rpc";

declare global {
  interface Window {
    postkit: {
      readonly platform: DesktopPlatform;
      request<K extends PostkitRequestName>(
        name: K,
        params: PostkitRequestParams<K>,
      ): Promise<PostkitResponse<K>>;
      on<K extends PostkitEventName>(
        event: K,
        handler: (payload: PostkitEventPayload<K>) => void,
      ): () => void;
      getPathForFile(file: File): string;
    };
  }
}

export {};
