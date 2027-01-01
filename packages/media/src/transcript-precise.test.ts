import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { FUSEALIGN_FILE_NAME, FUSEALIGN_SIZE_BYTES } from "./align.js";
import { runProcess } from "./process.js";
import { testCli, testModelFile } from "./test-cli.js";
import { ToolchainLive } from "./toolchain.js";
import {
  resolveAlignerDir,
  resolveWhisperModelsDir,
  transcribeMedia,
  WHISPER_MODELS,
} from "./transcribe.js";
import type { TranscribeOptions } from "./types.js";

test("Precise Sync retimes Standard captions while preserving text and other caption modes", async () => {
  const root = await mkdtemp(join(tmpdir(), "postkit-precise-"));
  const saved = Object.fromEntries(
    ["POSTKIT_WHISPER_DIR", "POSTKIT_WHISPER_PATH", "POSTKIT_FUSEALIGN_PATH"].map((k) => [
      k,
      process.env[k],
    ]),
  );
  try {
    process.env.POSTKIT_WHISPER_DIR = join(root, "whisper");
    const model = WHISPER_MODELS[0]!;
    await mkdir(resolveWhisperModelsDir(), { recursive: true });
    await mkdir(resolveAlignerDir(), { recursive: true });
    await testModelFile(join(resolveWhisperModelsDir(), model.fileName), model.sizeBytes);
    await testModelFile(join(resolveAlignerDir(), FUSEALIGN_FILE_NAME), FUSEALIGN_SIZE_BYTES);
    process.env.POSTKIT_WHISPER_PATH = await testCli(
      join(root, "whisper-cli"),
      `
      const i = process.argv.indexOf("-of");
      if (i !== -1) await Bun.write(process.argv[i+1] + ".json", JSON.stringify({
        result: {language: "en"},
        transcription: [
          {text: " First line.", offsets: {from: 0, to: 1000}, tokens: [
            {text:" First",offsets:{from:100,to:300}}, {text:" line.",offsets:{from:400,to:800}}
          ]},
          {text:" Another line.", offsets:{from:1200,to:2200}, tokens:[
            {text:" Another",offsets:{from:1300,to:1500}}, {text:" line.",offsets:{from:1600,to:2000}}
          ]}
        ]
      }));
    `,
    );
    process.env.POSTKIT_FUSEALIGN_PATH = await testCli(
      join(root, "fusealign-cli"),
      `
      if (!process.argv.includes("--help")) console.log(JSON.stringify([
        {word:"First",start:0.2,end:0.3}, {word:"line.",start:0.5,end:0.85},
        {word:"Another",start:1.4,end:1.55}, {word:"line.",start:1.7,end:2.05}
      ]));
    `,
    );
    const inputPath = join(root, "voice.wav");
    expect(
      (await runProcess("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=d=3", inputPath]))
        .exitCode,
    ).toBe(0);
    const run = (
      captionMode: TranscribeOptions["captionMode"],
      tightWordSync: boolean,
      outputDir = root,
    ) =>
      Effect.runPromise(
        transcribeMedia({
          inputPath,
          outputDir,
          modelId: model.id,
          language: "en",
          captionMode,
          tightWordSync,
          formats: ["srt", "vtt", "txt"],
          device: "cpu",
        }).pipe(Effect.provide(ToolchainLive)),
      );
    const plain = await run("standard", false);
    const precise = await run("standard", true);
    expect(plain.segments).toEqual([
      { text: "First line.", startMs: 0, endMs: 1000 },
      { text: "Another line.", startMs: 1200, endMs: 2200 },
    ]);
    expect(precise.segments).toEqual([
      { text: "First line.", startMs: 200, endMs: 850 },
      { text: "Another line.", startMs: 1400, endMs: 2050 },
    ]);
    expect(await readFile(precise.outputPaths.srt!, "utf8")).toContain(
      "00:00:00,200 --> 00:00:00,850",
    );
    expect(await readFile(precise.outputPaths.vtt!, "utf8")).toContain(
      "00:00:00.200 --> 00:00:00.850",
    );
    expect(await readFile(precise.outputPaths.txt!, "utf8")).toBe(
      await readFile(plain.outputPaths.txt!, "utf8"),
    );
    const word = await run("word", true);
    expect(word.segments).toEqual(
      precise.words!.map((w) => ({ text: w.word, startMs: w.startMs, endMs: w.endMs })),
    );
    const short = await run("short", true);
    expect(short.segments[0]?.startMs).toBe(200);

    const retryDir = join(root, "retry");
    const realLink = fs.link;
    const link = spyOn(fs, "link")
      .mockImplementationOnce((...args) => realLink(...args))
      .mockRejectedValueOnce(Object.assign(new Error("injected publish failure"), { code: "EIO" }));
    try {
      await expect(run("standard", true, retryDir)).rejects.toThrow(
        "Failed writing transcript files",
      );
      expect(await fs.readdir(retryDir)).toEqual([]);
    } finally {
      link.mockRestore();
    }
    const retry = await run("standard", true, retryDir);
    expect(retry.outputPaths.srt).toBe(join(retryDir, "voice.srt"));
    expect((await fs.readdir(retryDir)).sort()).toEqual(["voice.srt", "voice.txt", "voice.vtt"]);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
