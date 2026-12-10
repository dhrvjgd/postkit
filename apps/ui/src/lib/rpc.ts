import type { PostkitRPCSchema } from "@postkit/media/rpc";
import { Electroview } from "electrobun/view";

type MessageMap = PostkitRPCSchema["webview"]["messages"];
type Listener<K extends keyof MessageMap> = (payload: MessageMap[K]) => void;

const listeners: {
  [K in keyof MessageMap]: Set<Listener<K>>;
} = {
  toolchainProgress: new Set(),
  appUpdateState: new Set(),
  batchItemStart: new Set(),
  batchItemProgress: new Set(),
  batchItemComplete: new Set(),
  batchItemError: new Set(),
  batchComplete: new Set(),
  batchCancelled: new Set(),
};

function emit<K extends keyof MessageMap>(key: K, payload: MessageMap[K]) {
  for (const fn of listeners[key]) {
    fn(payload);
  }
}

export const isDesktopRuntime = typeof window !== "undefined" && Boolean(window.__electrobun);

const rpc = Electroview.defineRPC<PostkitRPCSchema>({
  maxRequestTime: Infinity,
  handlers: {
    requests: {},
    messages: {
      toolchainProgress: (payload) => emit("toolchainProgress", payload),
      appUpdateState: (payload) => emit("appUpdateState", payload),
      batchItemStart: (payload) => emit("batchItemStart", payload),
      batchItemProgress: (payload) => emit("batchItemProgress", payload),
      batchItemComplete: (payload) => emit("batchItemComplete", payload),
      batchItemError: (payload) => emit("batchItemError", payload),
      batchComplete: (payload) => emit("batchComplete", payload),
      batchCancelled: (payload) => emit("batchCancelled", payload),
    },
  },
});

if (isDesktopRuntime) {
  new Electroview({ rpc });
}

export const desktopRpc = rpc.request;

export function onRpcMessage<K extends keyof MessageMap>(
  event: K,
  handler: Listener<K>,
): () => void {
  listeners[event].add(handler);
  return () => {
    listeners[event].delete(handler);
  };
}
