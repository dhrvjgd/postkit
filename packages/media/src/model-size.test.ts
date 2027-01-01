import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect } from "effect";

import { FUSEALIGN_FILE_NAME, FUSEALIGN_SIZE_BYTES } from "./align.js";
import { CLEANUP_MODELS, getAudioCleanupStatus, resolveCleanupModelsDir } from "./cleanup.js";
import { hasExpectedFileSize } from "./download.js";
import {
  getVocalSeparatorStatus,
  resolveSeparationModelsDir,
  SEPARATION_MODELS,
} from "./separate.js";
import { testModelFile } from "./test-cli.js";
import {
  downloadAlignerModel,
  getTranscribeStatus,
  resolveAlignerDir,
  resolveWhisperModelsDir,
  WHISPER_MODELS,
} from "./transcribe.js";

test("pinned model sizes reject both truncated and oversized files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "postkit-model-size-"));
  try {
    const path = join(dir, "pinned.bin");
    expect(await hasExpectedFileSize(path, 100)).toBe(false);
    await writeFile(path, "short");
    expect(await hasExpectedFileSize(path, 100)).toBe(false);
    await truncate(path, 100);
    expect(await hasExpectedFileSize(path, 100)).toBe(true);
    await truncate(path, 101);
    expect(await hasExpectedFileSize(path, 100)).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("model inventories reject incomplete downloads, and an incomplete aligner can be retried", async () => {
  const dir = await mkdtemp(join(tmpdir(), "postkit-model-inventory-"));
  const env = {
    POSTKIT_WHISPER_DIR: join(dir, "whisper"),
    POSTKIT_SEPARATION_MODELS_DIR: join(dir, "separation"),
    POSTKIT_CLEANUP_DIR: join(dir, "cleanup"),
  };
  const prev = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const whisper = WHISPER_MODELS[0]!;
    const separator = SEPARATION_MODELS[0]!;
    const cleanup = CLEANUP_MODELS.find((m) => m.id === "sidon-v0.1-q8_0")!;
    const alignerPath = join(resolveAlignerDir(), FUSEALIGN_FILE_NAME);
    const paths = [
      [join(resolveWhisperModelsDir(), whisper.fileName), whisper.sizeBytes],
      [join(resolveSeparationModelsDir(), separator.fileName), separator.sizeBytes],
      [join(resolveCleanupModelsDir(), cleanup.fileName), cleanup.sizeBytes],
      [alignerPath, FUSEALIGN_SIZE_BYTES],
    ] as const;
    for (const [path] of paths) {
      await mkdir(dirname(path), { recursive: true });
      await testModelFile(path, 2 * 1024 * 1024);
    }
    const statuses = async () => {
      const [transcribe, separation, audioCleanup] = await Promise.all([
        Effect.runPromise(getTranscribeStatus()),
        Effect.runPromise(getVocalSeparatorStatus()),
        Effect.runPromise(getAudioCleanupStatus()),
      ]);
      return [
        transcribe.models.find((m) => m.id === whisper.id)?.installed,
        separation.models.find((m) => m.id === separator.id)?.installed,
        audioCleanup.models.find((m) => m.id === cleanup.id)?.installed,
        transcribe.aligner?.installed,
      ];
    };
    expect(await statuses()).toEqual([false, false, false, false]);
    // No external download: stop at the network boundary and verify a stale
    // partial file no longer short-circuits the retry.
    const fetcher = spyOn(globalThis, "fetch").mockRejectedValue(new Error("retry attempted"));
    try {
      await expect(Effect.runPromise(downloadAlignerModel())).rejects.toThrow("retry attempted");
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      fetcher.mockRestore();
    }
    for (const [path, size] of paths) await truncate(path, size);
    expect(await statuses()).toEqual([true, true, true, true]);
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
