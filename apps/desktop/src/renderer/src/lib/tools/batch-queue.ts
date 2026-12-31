import type { PremiereProject } from "@postkit/media/rpc";

export interface BatchItem<Progress, Result> {
  id: string;
  premiereProject?: PremiereProject;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  progress: Progress | null;
  result: Result | null;
  error: string | null;
}

type Job = { jobId: string };
type Outcome<Result> =
  | { id: string; status: "completed"; result: Result }
  | { id: string; status: "failed"; message: string };

type Entry = BatchItem<unknown, unknown>;

function pendingItem(batch: { jobId: string | null; items: Entry[] }, jobId: string, id: string) {
  if (batch.jobId !== jobId) return;
  const item = batch.items.find((item) => item.id === id);
  return item?.status === "queued" || item?.status === "running" ? item : undefined;
}

// The renderer wraps this plain object in $state. A completed item stays terminal
// across jobs until the user chooses to repeat a fully completed batch.
export function createBatchQueue<Item extends Entry>(
  onComplete: (result: NonNullable<Item["result"]>, project?: PremiereProject) => void,
) {
  return {
    items: [] as Item[],
    jobId: null as string | null,
    starting: false,
    cancelling: false,

    get busy() {
      return this.starting || this.jobId !== null;
    },

    get action(): "start" | "retry" | "remaining" | "repeat" {
      if (!this.items.length || this.items.some((item) => item.status === "queued")) return "start";
      if (this.items.some((item) => item.status === "cancelled" || item.status === "running"))
        return "remaining";
      if (this.items.some((item) => item.status === "failed")) return "retry";
      return "repeat";
    },

    async start(submit: (pending: Item[]) => Promise<Job>) {
      if (this.busy || !this.items.length) return;
      const action = this.action;
      const pending = this.items.filter((item) => {
        if (action === "start") return item.status === "queued";
        return action === "repeat" || item.status === "failed" || item.status === "cancelled";
      });
      this.starting = true;
      try {
        const { jobId } = await submit(pending);
        this.jobId = jobId;
        for (const item of pending) {
          item.status = "queued";
          item.progress = null;
          item.result = null;
          item.error = null;
        }
      } finally {
        this.starting = false;
      }
    },

    async cancel(request: (job: Job) => Promise<{ cancelled: boolean }>) {
      const jobId = this.jobId;
      if (!jobId || this.cancelling) return;
      this.cancelling = true;
      try {
        const { cancelled } = await request({ jobId });
        if (!cancelled && this.jobId === jobId) this.cancelling = false;
      } catch (error) {
        if (this.jobId !== jobId) return;
        this.cancelling = false;
        throw error;
      }
    },

    progress(jobId: string, id: string, progress: Item["progress"]) {
      const item = pendingItem(this, jobId, id);
      if (!item) return;
      item.status = "running";
      item.progress = progress;
    },

    complete(jobId: string, id: string, result: NonNullable<Item["result"]>) {
      const item = pendingItem(this, jobId, id);
      if (!item) return;
      item.status = "completed";
      item.progress = null;
      item.result = result;
      onComplete(result, item.premiereProject);
    },

    fail(jobId: string, id: string, message: string) {
      const item = pendingItem(this, jobId, id);
      if (!item) return;
      item.status = "failed";
      item.progress = null;
      item.error = message;
    },

    finish(jobId: string, results: readonly Outcome<NonNullable<Item["result"]>>[]) {
      if (this.jobId !== jobId) return false;
      for (const outcome of results) {
        if (outcome.status === "completed") this.complete(jobId, outcome.id, outcome.result);
        else this.fail(jobId, outcome.id, outcome.message);
      }
      this.jobId = null;
      this.cancelling = false;
      return true;
    },

    stop(jobId: string, error?: string) {
      if (this.jobId !== jobId) return false;
      for (const item of this.items) {
        if (item.status === "queued" || item.status === "running") {
          item.status = error ? "failed" : "cancelled";
          item.error = error ?? null;
          item.progress = null;
        }
      }
      this.jobId = null;
      this.cancelling = false;
      return true;
    },
  };
}
