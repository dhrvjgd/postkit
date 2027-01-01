import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { separateMedia, SEPARATION_MODELS } from "./separate.js";
import { testCli, testModelFile } from "./test-cli.js";
import { ToolchainLive } from "./toolchain.js";
import type { SeparateOptions } from "./types.js";

const previous = {
  POSTKIT_SEPARATION_MODELS_DIR: process.env.POSTKIT_SEPARATION_MODELS_DIR,
  POSTKIT_BSROFORMER_PATH: process.env.POSTKIT_BSROFORMER_PATH,
};
let dir: string;
let source: string;

function ffmpeg(...args: string[]) {
  const result = Bun.spawnSync(["ffmpeg", "-v", "error", ...args]);
  if (result.exitCode) throw new Error(result.stderr.toString());
  return result.stdout;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "postkit-stems-"));
  process.env.POSTKIT_SEPARATION_MODELS_DIR = dir;
  for (const model of SEPARATION_MODELS) {
    await testModelFile(join(dir, model.fileName), model.sizeBytes);
  }
  // Deterministic stems with different levels let us detect swapped tracks,
  // accidental normalization and including vocals in a six-stem backing mix.
  process.env.POSTKIT_BSROFORMER_PATH = await testCli(
    join(dir, "separator"),
    `
    const [model, mix, output] = process.argv.slice(2);
    if (model === "--help") process.exit(0);
    const count = model.includes("SW-6stem") ? 6 : model.includes("deux") ? 2 : 1;
    for (let i = 0; i < count; i++) {
      const path = count === 1 ? output : output.replace(".wav", "_stem_" + i + ".wav");
      const level = i === (count === 6 ? 3 : 0) ? 0.25 : 0.125;
      const result = Bun.spawnSync(["ffmpeg", "-v", "error", "-i", mix,
        "-af", "volume=" + level, "-c:a", "pcm_f32le", "-rf64", "always", path]);
      if (result.exitCode) throw new Error(result.stderr.toString());
    }
  `,
  );
  source = join(dir, "input.mp4");
  ffmpeg(
    "-f",
    "lavfi",
    "-i",
    "color=size=160x90:duration=1",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=550:duration=1",
    "-c:v",
    "libx264",
    "-ac",
    "2",
    "-c:a",
    "aac",
    source,
  );
}, 20000);

afterAll(async () => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});

const separate = (
  options: Pick<SeparateOptions, "modelId" | "selectedStems" | "remuxVideoDualTrack"> & {
    outputDir?: string;
  },
) =>
  Effect.runPromise(
    separateMedia({
      inputPath: source,
      outputDir: dir,
      device: "cpu",
      outputFormat: "wav",
      wavBitDepth: 32,
      mode: "both",
      ...options,
    }).pipe(Effect.provide(ToolchainLive)),
  );

function samples(path: string, track = 0) {
  const pcm = ffmpeg("-i", path, "-map", "0:a:" + track, "-f", "f32le", "-");
  return new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
}

test("single-output separation subtracts vocals from the mix without changing levels", async () => {
  const result = await separate({ modelId: "bs-roformer-anvuew" });
  const mix = samples(source);
  const vocals = samples(result.vocalsPath!);
  const instrumental = samples(result.instrumentalPath!);
  expect(instrumental.length).toBe(mix.length);
  expect(vocals.length).toBe(mix.length);
  for (let i = 100; i < mix.length; i += 997) {
    expect(vocals[i]!).toBeCloseTo(mix[i]! * 0.25, 6);
    expect(instrumental[i]!).toBeCloseTo(mix[i]! * 0.75, 6);
  }
}, 15000);

test("a model with a native instrumental returns that track without subtracting", async () => {
  const result = await separate({
    modelId: "melband-roformer-deux",
    selectedStems: ["instrumental"],
  });
  expect(result.vocalsPath).toBeNull();
  const mix = samples(source);
  const instrumental = samples(result.instrumentalPath!);
  expect(instrumental.length).toBe(mix.length);
  for (let i = 100; i < mix.length; i += 997)
    expect(instrumental[i]!).toBeCloseTo(mix[i]! * 0.125, 6);
}, 15000);

test("dual-track video keeps vocals and sums all five backing stems even when saving only drums", async () => {
  const result = await separate({
    modelId: "bs-roformer-sw-6stem",
    selectedStems: ["drums"],
    remuxVideoDualTrack: true,
  });
  expect(Object.keys(result.stemPaths!)).toEqual(["drums"]);
  const rms = (s: Float32Array) => Math.sqrt(s.reduce((sum, v) => sum + v * v, 0) / s.length);
  const level = rms(samples(source));
  expect(rms(samples(result.stemPaths!.drums!)) / level).toBeCloseTo(0.125, 5);
  expect(rms(samples(result.remuxedVideoPath!, 0)) / level).toBeCloseTo(0.25, 1);
  expect(rms(samples(result.remuxedVideoPath!, 1)) / level).toBeCloseTo(0.625, 1);
}, 15000);

test("failed multi-stem publication rolls back the group so retry uses original filenames", async () => {
  const outputDir = join(dir, "retry");
  const options = {
    modelId: "melband-roformer-deux",
    selectedStems: ["vocals", "instrumental"],
    outputDir,
  } as const;
  const realLink = fs.link;
  const link = spyOn(fs, "link")
    .mockImplementationOnce((...args) => realLink(...args))
    .mockRejectedValueOnce(Object.assign(new Error("injected publish failure"), { code: "EIO" }));
  try {
    await expect(
      separate({ ...options, selectedStems: [...options.selectedStems] }),
    ).rejects.toThrow("injected publish failure");
    expect(await fs.readdir(outputDir)).toEqual([]);
  } finally {
    link.mockRestore();
  }
  const retry = await separate({ ...options, selectedStems: [...options.selectedStems] });
  expect(retry.vocalsPath).toBe(join(outputDir, "input_vocals.wav"));
  expect(retry.instrumentalPath).toBe(join(outputDir, "input_instrumental.wav"));
  expect((await fs.readdir(outputDir)).sort()).toEqual([
    "input_instrumental.wav",
    "input_vocals.wav",
  ]);
}, 30000);
