import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { downloadToFile, isDownloadAbortError } from "./download.js";
import { DOWNLOAD_CANCELLED_MESSAGE } from "./rpc.js";
import { downloadSeparationModel, ensureBsRoformerBinary } from "./separate.js";

describe("download cancellation", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  test("rejects immediately when signal is already aborted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "postkit-dl-abort-"));
    dirs.push(dir);
    const controller = new AbortController();
    controller.abort();

    let caught: unknown;
    try {
      await downloadToFile(
        "http://127.0.0.1:1/never-fetched",
        join(dir, "model.bin"),
        "model.bin",
        10,
        undefined,
        controller.signal,
      );
    } catch (err) {
      caught = err;
    }
    expect(isDownloadAbortError(caught)).toBe(true);
    expect((caught as Error).message).toBe(DOWNLOAD_CANCELLED_MESSAGE);
    expect(await readdir(dir)).toEqual([]);
  });

  test("aborts a streaming download mid-transfer and removes partial files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "postkit-dl-stream-"));
    dirs.push(dir);
    const controller = new AbortController();
    let timer: ReturnType<typeof setInterval> | undefined;

    const server = Bun.serve({
      port: 0,
      fetch() {
        const chunk = new Uint8Array(64 * 1024).fill(7);
        const body = new ReadableStream<Uint8Array>({
          start(streamController) {
            streamController.enqueue(chunk);
            timer = setInterval(() => {
              try {
                streamController.enqueue(chunk);
              } catch {
                if (timer) clearInterval(timer);
              }
            }, 25);
          },
          cancel() {
            if (timer) clearInterval(timer);
          },
        });
        return new Response(body, {
          headers: { "content-length": String(64 * 1024 * 1000) },
        });
      },
    });

    try {
      let caught: unknown;
      try {
        await downloadToFile(
          `http://127.0.0.1:${server.port}/model.bin`,
          join(dir, "model.bin"),
          "model.bin",
          64 * 1024 * 1000,
          () => controller.abort(),
          controller.signal,
        );
      } catch (err) {
        caught = err;
      }
      expect(isDownloadAbortError(caught)).toBe(true);
      expect((caught as Error).message).toBe(DOWNLOAD_CANCELLED_MESSAGE);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      if (timer) clearInterval(timer);
      server.stop(true);
    }
  });

  test("cleans partial downloads if the destination cannot be replaced", async () => {
    const dir = await mkdtemp(join(tmpdir(), "postkit-dl-rename-"));
    dirs.push(dir);
    const target = join(dir, "existing");
    await mkdir(target);
    const server = Bun.serve({ port: 0, fetch: () => new Response("data") });
    try {
      await expect(
        downloadToFile(`http://127.0.0.1:${server.port}/model`, target, "model", 4),
      ).rejects.toThrow();
      expect(await readdir(dir)).toEqual(["existing"]);
    } finally {
      server.stop(true);
    }
  });

  test("aborts ensureBsRoformerBinary and downloadSeparationModel cleanly without leaving partial files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "postkit-sep-dl-abort-"));
    dirs.push(dir);
    const prevSepModelsDir = process.env["POSTKIT_SEPARATION_MODELS_DIR"];
    const prevBsPath = process.env["POSTKIT_BSROFORMER_PATH"];
    process.env["POSTKIT_SEPARATION_MODELS_DIR"] = join(dir, "uvr");
    // An already installed binary must not turn a cancelled setup into a success.
    process.env["POSTKIT_BSROFORMER_PATH"] = process.execPath;

    try {
      const controller = new AbortController();
      controller.abort();

      await expect(
        Effect.runPromise(ensureBsRoformerBinary(undefined, controller.signal)),
      ).rejects.toThrow(DOWNLOAD_CANCELLED_MESSAGE);

      await expect(
        Effect.runPromise(
          downloadSeparationModel("bs-roformer-anvuew", undefined, controller.signal),
        ),
      ).rejects.toThrow(DOWNLOAD_CANCELLED_MESSAGE);

      expect(await readdir(dir)).toEqual([]);
    } finally {
      if (prevSepModelsDir === undefined) delete process.env["POSTKIT_SEPARATION_MODELS_DIR"];
      else process.env["POSTKIT_SEPARATION_MODELS_DIR"] = prevSepModelsDir;
      if (prevBsPath === undefined) delete process.env["POSTKIT_BSROFORMER_PATH"];
      else process.env["POSTKIT_BSROFORMER_PATH"] = prevBsPath;
    }
  });
});
