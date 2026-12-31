import {
  renderWorkflow,
  type WorkflowArtifact,
  type WorkflowMediaJob,
  type WorkflowProgress,
} from "@postkit/media";

export type WorkerEvent =
  | { type: "progress"; progress: WorkflowProgress }
  | { type: "done"; files: WorkflowArtifact[] }
  | { type: "error"; message: string };

const controller = new AbortController();
const port = process.parentPort;
const post = (event: WorkerEvent) => port.postMessage(event);

port.on("message", async ({ data }: { data: WorkflowMediaJob | "cancel" }) => {
  if (data === "cancel") {
    controller.abort();
    return;
  }
  try {
    const files = await renderWorkflow(data, controller.signal, (progress) =>
      post({ type: "progress", progress }),
    );
    post({ type: "done", files });
  } catch (error) {
    post({ type: "error", message: error instanceof Error ? error.message : String(error) });
  } finally {
    setTimeout(() => process.exit(0), 20).unref?.();
  }
});
