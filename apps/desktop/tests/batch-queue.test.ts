import { expect, mock, test } from "bun:test";

import { type BatchItem, createBatchQueue } from "../src/renderer/src/lib/tools/batch-queue.js";
import { planConversionOutputs } from "../src/renderer/src/lib/tools/hdr-outputs.js";

type Clip = BatchItem<number, string>;

function clip(id: string): Clip {
  return {
    id,
    premiereProject: { id: "edit", name: "Edit" },
    status: "queued",
    result: null,
    progress: null,
    error: null,
  };
}

function fixture() {
  const send = mock((_output: string, _project?: Clip["premiereProject"]) => {});
  const batch = createBatchQueue<Clip>(send);
  batch.items = [clip("A"), clip("B")];
  const runs: string[][] = [];
  const start = () =>
    batch.start(async (pending) => {
      runs.push(pending.map((item) => item.id));
      return { jobId: String(runs.length) };
    });
  return { batch, send, runs, start };
}

test("cancelling B after A completes retries only B and sends each result once", async () => {
  const { batch, send, runs, start } = fixture();
  await start();
  batch.complete("1", "A", "first.mp4");
  batch.progress("1", "B", 30);
  await batch.cancel(async ({ jobId }) => {
    expect(jobId).toBe("1");
    return { cancelled: true };
  });
  expect(batch.stop("1")).toBe(true);
  expect(batch.action).toBe("remaining");
  await start();
  expect(runs).toEqual([["A", "B"], ["B"]]);
  batch.complete("1", "B", "stale.mp4");
  expect(batch.stop("1")).toBe(false);
  expect(batch.finish("1", [])).toBe(false);
  batch.progress("2", "A", 55);
  batch.complete("2", "A", "duplicate.mp4");
  batch.complete("2", "B", "second.mp4");
  batch.fail("2", "B", "late error");
  batch.complete("2", "B", "duplicate.mp4");
  expect(batch.finish("2", [{ id: "B", status: "completed", result: "second.mp4" }])).toBe(true);
  expect(batch.items.map((item) => item.result)).toEqual(["first.mp4", "second.mp4"]);
  expect(send.mock.calls).toEqual([
    ["first.mp4", { id: "edit", name: "Edit" }],
    ["second.mp4", { id: "edit", name: "Edit" }],
  ]);
});

test("a worker error marks only unfinished items failed and keeps the reason for retry", async () => {
  const { batch, runs, start } = fixture();
  batch.items.push(clip("C"));
  await start();
  batch.complete("1", "A", "A1");
  batch.progress("1", "B", 30);
  expect(batch.stop("old", "stale failure")).toBe(false);
  expect(batch.stop("1", "FFmpeg is missing")).toBe(true);
  expect(batch.items.map(({ status, error }) => [status, error])).toEqual([
    ["completed", null],
    ["failed", "FFmpeg is missing"],
    ["failed", "FFmpeg is missing"],
  ]);
  expect(batch.action).toBe("retry");
  expect(batch.items[1]!.progress).toBeNull();
  await start();
  expect(runs[1]).toEqual(["B", "C"]);
  expect(batch.items[2]!.error).toBeNull();
});

test("Run remaining includes both failed and cancelled clips", async () => {
  const { batch, runs, start } = fixture();
  batch.items.push(clip("C"));
  await start();
  batch.complete("1", "A", "A1");
  batch.fail("1", "B", "encoder failed");
  batch.stop("1");
  expect(batch.action).toBe("remaining");
  await start();
  expect(runs[1]).toEqual(["B", "C"]);
});

test("new clips, failed items and explicit repeats get separate runs", async () => {
  const { batch, send, runs, start } = fixture();
  await start();
  batch.complete("1", "A", "A1");
  batch.fail("1", "B", "encoder failed");
  batch.finish("1", []);
  expect(batch.action).toBe("retry");
  batch.items.push(clip("C"));
  expect(batch.action).toBe("start");
  await start();
  // A batch summary can supply a completion missing from the individual events.
  batch.finish("2", [{ id: "C", status: "completed", result: "C1" }]);
  expect(batch.action).toBe("retry");
  await start();
  expect(batch.items[1]!.error).toBeNull();
  batch.finish("3", [{ id: "B", status: "completed", result: "B1" }]);
  expect(batch.action).toBe("repeat");
  await start();
  batch.complete("4", "A", "A2");
  expect(runs).toEqual([["A", "B"], ["C"], ["B"], ["A", "B", "C"]]);
  expect(send.mock.calls.map(([output]) => output)).toEqual(["A1", "C1", "B1", "A2"]);
});

test("starting twice cannot submit duplicate work and rejected starts preserve results", async () => {
  const { batch, runs, start } = fixture();
  await Promise.all([start(), start()]);
  expect(runs).toHaveLength(1);
  batch.complete("1", "A", "A1");
  batch.complete("1", "B", "B1");
  batch.finish("1", []);
  await expect(
    batch.start(async () => {
      throw new Error("updating");
    }),
  ).rejects.toThrow("updating");
  expect(batch.busy).toBe(false);
  expect(batch.items.map((item) => item.result)).toEqual(["A1", "B1"]);
});

test("an HDR retry reserves the completed clip's path, including previously allocated suffixes", () => {
  const input = {
    id: "B",
    inputPath: "D:/takes/B.mkv",
    outputPath: "C:/output/take.mp4",
    format: "mp4",
    codec: "h264",
    quality: "high",
    toneMap: "natural",
  } as const;
  const key = (path: string) => path.toLowerCase().replaceAll("\\", "/");
  expect(
    planConversionOutputs([input], ["c:\\OUTPUT\\Take.mp4", "C:/output/take_2.mp4"], key),
  ).toEqual([{ ...input, outputPath: "C:/output/take_3.mp4" }]);
});
