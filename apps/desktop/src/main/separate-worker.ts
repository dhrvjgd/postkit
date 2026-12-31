import {
  type BatchSeparateOptions,
  type BatchSeparateResult,
  separateBatchMedia,
  type SeparateProgress,
  type SeparateResult,
  ToolchainLive,
} from "@postkit/media";
import { Cause, Effect, Exit, Fiber } from "effect";
import type { Cause as EffectCause, Exit as EffectExit, Fiber as EffectFiber } from "effect";

export type SeparateWorkerRequest =
  { type: "start"; options: BatchSeparateOptions } | { type: "cancel" };

export type SeparateWorkerEvent =
  | { type: "itemStart"; itemId: string }
  | { type: "itemProgress"; itemId: string; progress: SeparateProgress }
  | { type: "itemComplete"; itemId: string; result: SeparateResult }
  | { type: "itemError"; itemId: string; message: string }
  | { type: "batchComplete"; result: BatchSeparateResult }
  | { type: "batchError"; cancelled: boolean; message: string };

const port = process.parentPort;

function post(event: SeparateWorkerEvent): void {
  port.postMessage(event);
}

function formatCauseMessage(cause: EffectCause.Cause<unknown>): string {
  const squashed = Cause.squash(cause);
  if (
    squashed &&
    typeof squashed === "object" &&
    "message" in squashed &&
    typeof squashed.message === "string"
  ) {
    return squashed.message;
  }
  return Cause.pretty(cause);
}

let activeFiber: EffectFiber.Fiber<BatchSeparateResult, unknown> | null = null;
let cancelRequested = false;

port.on("message", (event) => {
  const msg = event.data as SeparateWorkerRequest | undefined;
  if (!msg) return;

  if (msg.type === "cancel") {
    cancelRequested = true;
    if (activeFiber) {
      Effect.runFork(Fiber.interrupt(activeFiber));
    } else {
      process.exit(0);
    }
    return;
  }

  if (msg.type === "start") {
    if (activeFiber !== null) return;
    const fiber = Effect.runFork(
      separateBatchMedia(msg.options, {
        onItemStart: (itemId) => {
          post({ type: "itemStart", itemId });
        },
        onItemProgress: (itemId, progress) => {
          post({ type: "itemProgress", itemId, progress });
        },
        onItemComplete: (itemId, result) => {
          post({ type: "itemComplete", itemId, result });
        },
        onItemError: (itemId, message) => {
          post({ type: "itemError", itemId, message });
        },
      }).pipe(Effect.provide(ToolchainLive)),
    );

    activeFiber = fiber;
    fiber.addObserver((exit: EffectExit.Exit<BatchSeparateResult, unknown>) => {
      activeFiber = null;
      if (Exit.isSuccess(exit)) {
        post({ type: "batchComplete", result: exit.value });
      } else {
        const cancelled = cancelRequested || Cause.hasInterruptsOnly(exit.cause);
        post({
          type: "batchError",
          cancelled,
          message: cancelled ? "Separation cancelled" : formatCauseMessage(exit.cause),
        });
      }
      setTimeout(() => process.exit(0), 20).unref?.();
    });
  }
});
