import { join } from "node:path";

import type { renderWorkflow } from "@postkit/media";
import { utilityProcess } from "electron";

import type { WorkerEvent } from "./workflow-worker.js";

// Stem separation does CPU and memory intensive WAV processing. Keep it out
// of the UI process for workflows as well as standalone separation jobs.
export const renderInWorker: typeof renderWorkflow = (job, signal, progress) =>
  new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = utilityProcess.fork(join(__dirname, "workflow-worker.js"), [], {
      serviceName: "PostKit Workflow",
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const cancel = () => {
      try {
        worker.postMessage("cancel");
      } catch {
        // Worker may already have exited.
      }
      if (!timeout) {
        timeout = setTimeout(() => {
          try {
            worker.kill();
          } catch {
            // Worker may already have exited.
          }
        }, 3000);
        timeout.unref?.();
      }
    };
    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      timeout = undefined;
      signal.removeEventListener("abort", cancel);
    };
    signal.addEventListener("abort", cancel, { once: true });
    worker.on("message", (event: WorkerEvent) => {
      if (event.type === "progress") progress(event.progress);
      else if (event.type === "done") {
        cleanup();
        resolve(event.files);
      } else {
        cleanup();
        reject(new Error(event.message));
      }
    });
    worker.once("exit", (code) => {
      cleanup();
      reject(new Error(`Workflow worker exited unexpectedly (${code}).`));
    });
    try {
      worker.postMessage(job);
    } catch (error) {
      cleanup();
      try {
        worker.kill();
      } catch {
        // Worker may already have exited.
      }
      reject(error);
    }
  });
