import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { CLEANUP_MODELS } from "./cleanup.js";
import { probeMedia } from "./probe.js";
import { runProcess } from "./process.js";
import { SEPARATION_MODELS } from "./separate.js";
import { testCli, testModelFile } from "./test-cli.js";
import { ToolchainLive } from "./toolchain.js";
import { resolveWhisperModelsDir, WHISPER_MODELS } from "./transcribe.js";
import type { MediaInfo, TranscribeStatus, VocalSeparatorStatus } from "./types.js";
import { workflowSetupIssue } from "./workflow-readiness.js";
import { renderWorkflow } from "./workflow-runner.js";
import {
  stepAvailability,
  stepIssue,
  transcribeFormats,
  type Workflow,
  workflowIssue,
  workflowOutputs,
  type WorkflowStep,
} from "./workflow.js";

const recipe = (steps: WorkflowStep[], source: Workflow["source"] = "files"): Workflow => ({
  name: "Edit",
  id: "edit",
  source,
  steps,
  outputDir: null,
  presetPath: null,
});
const denoise = { type: "denoise", reduction: 12 } as const;
const combine = { type: "combine", mode: "append" } as const;
const normalize = { type: "normalize", loudness: -16 } as const;
const transcribe = {
  type: "transcribe",
  modelId: "large-v3-turbo-q5_0",
  format: "srt",
  language: "auto",
  captionMode: "standard",
} as const;
const send = { type: "premiere", destination: "root" } as const;
const hdr = {
  type: "hdr-to-sdr",
  codec: "h264",
  format: "mp4",
  toneMap: "natural",
  quality: "balanced",
} as const;

test("workflow outputs distinguish retained video, combined audio and Premiere captions", () => {
  const flac = { type: "export-audio", format: "flac" } as const;
  const txt = { ...transcribe, format: "txt" } as const;
  const preview = (workflow: Workflow, count: number) =>
    workflowOutputs(workflow, count).map((output) => [
      output.format,
      output.count,
      output.sendToPremiere,
    ]);
  expect(preview(recipe([]), 0)).toEqual([]);
  expect(preview(recipe([hdr, denoise, flac]), 1)).toEqual([
    ["mp4", 1, false],
    ["flac", 1, false],
  ]);
  expect(preview(recipe([hdr, combine, flac, send]), 2)).toEqual([
    ["mp4", 2, true],
    ["flac", 1, true],
  ]);
  expect(preview(recipe([hdr, combine, txt, send]), 2)).toEqual([
    ["mp4", 2, false],
    ["txt", 1, false],
    ["srt", 1, true],
  ]);
  expect(preview(recipe([denoise, txt]), 2)).toEqual([["txt", 2, false]]);
  expect(preview(recipe([transcribe, send], "timeline"), 0)).toEqual([["srt", 1, true]]);
  expect(preview(recipe([hdr, send]), 2)).toEqual([["mp4", 2, true]]);
  expect(preview(recipe([denoise, normalize]), 2)).toEqual([["wav", 2, false]]);
});

test("readiness checks the requested device for each step and requires FuseAlign only for precise sync", () => {
  const gpu = {
    id: "gpu",
    kind: "gpu",
    label: "GPU",
    shortLabel: "GPU",
    available: false,
  } as const;
  const model = WHISPER_MODELS.find((model) => model.id === transcribe.modelId)!;
  const whisper: TranscribeStatus = {
    ready: true,
    binaryReady: true,
    autoInstallSupported: true,
    managedDir: "",
    modelsDir: "",
    devices: [gpu],
    defaultDevice: "auto",
    models: [{ ...model, installed: true, filePath: model.fileName }],
  };
  const stemModel = SEPARATION_MODELS.find((model) => model.id === "bs-roformer-anvuew")!;
  const separator: VocalSeparatorStatus = {
    ready: true,
    bsRoformerBinaryReady: true,
    bsRoformerAutoInstallSupported: true,
    executionProviders: [],
    devices: [gpu],
    defaultDevice: "auto",
    modelsDir: "",
    models: [{ ...stemModel, installed: true, filePath: stemModel.fileName }],
  };
  const isolate = { type: "isolate", modelId: stemModel.id, stem: "vocals" } as const;
  const tools = { transcribe: whisper, separator };
  const gpuStep = { ...transcribe, device: "gpu" } as const;
  const check = (steps: WorkflowStep[]) => workflowSetupIssue(recipe(steps), tools);
  expect(check([{ ...isolate, device: "gpu" }, gpuStep])).toMatchObject({ stepIndex: 0 });
  expect(check([{ ...isolate, device: "cpu" }, gpuStep])).toMatchObject({ stepIndex: 1 });
  expect(check([isolate, { ...transcribe, device: "auto" }])).toBeNull();
  expect(check([{ ...transcribe, tightWordSync: true }])).toMatchObject({ tool: "fusealign" });
  expect(
    workflowSetupIssue(recipe([gpuStep]), {
      transcribe: { ...whisper, devices: [{ ...gpu, available: true }] },
    }),
  ).toBeNull();
});

test("a saved HDR workflow flags an unavailable encoder before launch without changing the recipe", () => {
  const qsv = { vendor: "Intel", backend: "qsv", h264: "h264_qsv", h265: null } as const;
  const pinned = { ...hdr, encoderPreference: "nvenc" } as const;
  const workflow = recipe([pinned]);
  expect(workflowSetupIssue(workflow, {})).toBeNull();
  const tools = { hardwareEncoders: [qsv] };
  expect(workflowSetupIssue(workflow, tools)).toMatchObject({
    stepIndex: 0,
    message: expect.stringContaining("NVENC"),
  });
  expect(pinned.encoderPreference).toBe("nvenc");
  expect(workflowSetupIssue(recipe([hdr]), { hardwareEncoders: [] })).toBeNull();
  const gpu = { ...hdr, encoderPreference: "gpu" } as const;
  expect(workflowSetupIssue(recipe([gpu]), tools)).toBeNull();
  expect(workflowSetupIssue(recipe([{ ...gpu, codec: "h265" }]), tools)).toMatchObject({
    stepIndex: 0,
  });
  expect(workflowSetupIssue(recipe([{ ...gpu, quality: "lossless" }]), tools)).toMatchObject({
    stepIndex: 0,
  });
  expect(workflowSetupIssue(recipe([{ ...hdr, encoderPreference: "qsv" }]), tools)).toBeNull();
});

test("DeepFilterNet3 runs on CPU without CrispASR even with an old device preference", () => {
  const model = CLEANUP_MODELS.find((model) => model.id === "deepfilternet3")!;
  const workflow = recipe([{ ...denoise, modelId: model.id, device: "gpu" }]);
  expect(
    workflowSetupIssue(workflow, {
      cleanup: {
        ready: true,
        crispAsrBinaryReady: false,
        autoInstallSupported: true,
        devices: [],
        defaultDevice: "cpu",
        modelsDir: "",
        models: [{ ...model, installed: true, filePath: model.fileName }],
      },
    }),
  ).toBeNull();
});

test("validates order, source and step settings before using persisted data", () => {
  expect(
    workflowIssue(
      recipe([{ type: "denoise", reduction: 12, modelId: "deepfilternet3", attenuationDb: 80 }]),
    ),
  ).toBeNull();
  expect(
    workflowIssue(
      recipe([{ type: "denoise", reduction: 12, modelId: "sidon-v0.1-q8_0", device: "gpu" }]),
    ),
  ).toBeNull();
  expect(workflowIssue(recipe([denoise, combine, transcribe, send]))).toBeNull();
  expect(workflowIssue(recipe([denoise, transcribe], "timeline"))).toBeNull();
  expect(
    workflowIssue(
      recipe(
        [{ type: "combine", mode: "append", premiereScope: "selected" }, transcribe],
        "timeline",
      ),
    ),
  ).toBeNull();
  expect(
    workflowIssue(
      recipe([{ type: "combine", mode: "mix", premiereScope: "timeline" }], "timeline"),
    ),
  ).toBeNull();
  expect(
    workflowIssue(
      recipe([
        {
          ...transcribe,
          language: "hi-en",
          formats: ["srt", "txt"],
          tightWordSync: true,
          gapless: true,
          translateToEnglish: false,
          device: "gpu",
        },
      ]),
    ),
  ).toBeNull();
  expect(
    workflowIssue(
      recipe([
        { ...hdr, encoderPreference: "cpu" },
        { type: "isolate", modelId: "bs-roformer-anvuew", stem: "vocals", device: "gpu" },
      ]),
    ),
  ).toBeNull();
  expect(transcribeFormats(transcribe)).toEqual(["srt"]);
  expect(transcribeFormats({ ...transcribe, formats: ["vtt", "srt", "vtt"] })).toEqual([
    "vtt",
    "srt",
  ]);
  for (const invalid of [
    recipe([]),
    recipe([send]),
    recipe([send, denoise]),
    recipe([combine, combine]),
    recipe([combine, combine], "timeline"),
    recipe([{ type: "combine", mode: "append", premiereScope: "click" as unknown as "selected" }]),
    recipe([hdr], "timeline"),
    recipe([denoise, hdr]),
    recipe([transcribe, normalize]),
    recipe([{ type: "export-audio", format: "wav" }, denoise]),
    recipe([{ ...hdr, codec: "prores" }]),
    recipe([{ ...normalize, loudness: 50 }]),
    recipe([{ type: "isolate", stem: "drums", modelId: "bs-roformer-anvuew" }]),
    recipe([
      {
        type: "isolate",
        stem: "vocals",
        modelId: "bs-roformer-anvuew",
        device: "tpu" as unknown as "auto",
      },
    ]),
    recipe([{ ...hdr, encoderPreference: "tpu" as unknown as "auto" }]),
    recipe([{ ...denoise, reduction: NaN }]),
    recipe([{ ...transcribe, formats: [] }]),
    recipe([{ ...transcribe, formats: ["docx" as unknown as "srt"] }]),
    recipe([{ ...transcribe, device: "tpu" as unknown as "auto" }]),
    recipe([{ ...transcribe, tightWordSync: "yes" as unknown as boolean }]),
    recipe([{ type: "unknown" } as unknown as WorkflowStep]),
  ])
    expect(workflowIssue(invalid)).toBeTruthy();
});

const media = (kind: "audio" | "video", hasAudio: boolean, fileName = "clip"): MediaInfo => ({
  mediaKind: kind,
  filePath: `/tmp/${fileName}`,
  fileName,
  fileSizeBytes: 100,
  durationSeconds: 1,
  width: kind === "video" ? 1920 : 0,
  height: kind === "video" ? 1080 : 0,
  fps: kind === "video" ? 30 : null,
  codecName: kind === "video" ? "h264" : "pcm_s16le",
  codecProfile: null,
  pixelFormat: kind === "video" ? "yuv420p" : "",
  bitDepth: kind === "video" ? 8 : null,
  videoBitrateBps: null,
  bitrateBps: null,
  containerFormat: kind === "video" ? "mp4" : "wav",
  colorSpace: "",
  colorTransfer: "",
  colorPrimaries: "",
  hdrType: "sdr",
  isHdr: false,
  hdrPeakNits: null,
  dolbyVisionProfile: null,
  hasAudio,
  audioCodec: hasAudio ? "pcm_s16le" : null,
  audioChannels: hasAudio ? 2 : null,
  audioSampleRate: hasAudio ? 48000 : null,
  device: null,
  software: null,
  capturedAt: null,
});

test("gates Combine and remaining steps by source, attached media, and step rules", () => {
  const audio1 = media("audio", true, "a.wav");
  const audio2 = media("audio", true, "b.wav");
  const videoAudio = media("video", true, "clip.mp4");
  const videoSilent = media("video", false, "silent.mp4");

  expect(stepAvailability("combine", recipe([]), [])).toBeTruthy();
  expect(stepAvailability("combine", recipe([]), [audio1])).toBeTruthy();
  expect(stepAvailability("combine", recipe([]), [audio1, videoSilent])).toBeTruthy();
  expect(stepAvailability("combine", recipe([]), [audio1, audio2])).toBeNull();
  expect(stepAvailability("combine", recipe([]), [audio1, videoAudio])).toBeNull();
  expect(stepAvailability("combine", recipe([combine]), [audio1, audio2])).toBeTruthy();
  expect(stepAvailability("combine", recipe([], "timeline"), [])).toBeNull();
  expect(stepAvailability("combine", recipe([combine], "timeline"), [])).toBeTruthy();

  expect(stepAvailability("hdr-to-sdr", recipe([]), [])).toBeNull();
  expect(stepAvailability("hdr-to-sdr", recipe([]), [videoSilent])).toBeNull();
  expect(stepAvailability("hdr-to-sdr", recipe([]), [videoAudio, audio1])).toBeTruthy();
  expect(stepAvailability("hdr-to-sdr", recipe([], "timeline"), [])).toBeTruthy();

  expect(stepAvailability("transcribe", recipe([]), [audio1])).toBeNull();
  expect(stepAvailability("transcribe", recipe([]), [videoSilent])).toBeTruthy();
  expect(
    stepAvailability("transcribe", recipe([{ type: "export-audio", format: "wav" }]), [audio1]),
  ).toBeTruthy();
  expect(stepAvailability("export-audio", recipe([transcribe]), [audio1])).toBeTruthy();

  expect(stepAvailability("premiere", recipe([]), [audio1])).toBeTruthy();
  expect(stepAvailability("premiere", recipe([denoise]), [audio1])).toBeNull();
  expect(stepAvailability("premiere", recipe([denoise, send]), [audio1])).toBeTruthy();

  expect(stepIssue(combine, 0, recipe([combine]), [audio1])).toContain("2+");
  expect(stepIssue(combine, 0, recipe([combine]), [audio1, audio2])).toBeNull();
  expect(stepIssue(combine, 0, recipe([combine], "timeline"), [])).toBeNull();
  expect(stepIssue(combine, 1, recipe([combine, combine], "timeline"), [])).toContain("once");
  expect(stepIssue(hdr, 1, recipe([denoise, hdr]), [videoAudio])).toContain("first");
  expect(stepIssue(hdr, 0, recipe([hdr]), [audio1])).toContain("video");
  expect(stepIssue(send, 0, recipe([send, denoise]), [audio1])).toContain("last");
  expect(stepIssue(transcribe, 0, recipe([transcribe]), [videoSilent])).toContain("audio");
});

describe("local audio workflows", () => {
  let scratch: string;
  let paths: string[];
  const info = (path: string) =>
    Effect.runPromise(probeMedia(path).pipe(Effect.provide(ToolchainLive)));

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "postkit-test-audio-"));
    paths = [];
    for (const [index, spec] of [
      "anullsrc=r=44100:cl=mono:d=0.5",
      "sine=sample_rate=48000:duration=1",
    ].entries()) {
      const folder = join(scratch, String(index));
      await mkdir(folder);
      const path = join(folder, "same name.wav");
      const result = await runProcess("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", spec, path]);
      if (result.exitCode) throw new Error(result.stderr);
      paths.push(path);
    }
  });

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  test("transcript JSON identifies the original files or sequence after processing", async () => {
    const previous = {
      POSTKIT_WHISPER_DIR: process.env.POSTKIT_WHISPER_DIR,
      POSTKIT_WHISPER_PATH: process.env.POSTKIT_WHISPER_PATH,
    };
    try {
      process.env.POSTKIT_WHISPER_DIR = join(scratch, "whisper");
      process.env.POSTKIT_WHISPER_PATH = await testCli(
        join(scratch, "whisper-cli"),
        `
        const i = process.argv.indexOf("-of");
        if (i !== -1) await Bun.write(process.argv[i + 1] + ".json", JSON.stringify({
          result: { language: "en" },
          transcription: [{ offsets: { from: 0, to: 500 }, text: "Test" }]
        }));
      `,
      );
      await mkdir(resolveWhisperModelsDir(), { recursive: true });
      const model = WHISPER_MODELS.find((spec) => spec.id === transcribe.modelId)!;
      await testModelFile(join(resolveWhisperModelsDir(), model.fileName), model.sizeBytes);
      const step = { ...transcribe, format: "json" } as const;
      for (const [name, workflow, filePaths, source] of [
        ["single", recipe([denoise, step]), [paths[0]!], { inputPath: paths[0] }],
        ["combined", recipe([combine, step, send]), paths, { inputPaths: paths }],
        ["timeline", recipe([step], "timeline"), [paths[1]!], { sequenceName: "Edit" }],
      ] as const) {
        const folder = join(scratch, name);
        await mkdir(folder);
        const outputs = await renderWorkflow(
          {
            workflow,
            filePaths: [...filePaths],
            scratch: folder,
            sequenceName: name === "timeline" ? "Edit" : undefined,
          },
          new AbortController().signal,
          () => {},
        );
        const json = await Bun.file(outputs[0]!.path).json();
        expect(json).toMatchObject(source);
        if (name !== "single") expect(json.inputPath).toBeUndefined();
        expect(outputs[0]!.sendToPremiere).toBe(false);
        if (name === "combined") {
          expect(outputs).toHaveLength(2);
          expect(outputs[1]!.sendToPremiere).toBe(true);
          expect(outputs[1]!.path).toEndWith(".srt");
          expect(await Bun.file(outputs[1]!.path).text()).toContain("Test");
        } else {
          expect(outputs).toHaveLength(1);
        }
      }
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 20000);

  test("denoises per file, then joins in order across rates, normalizes and exports a single FLAC", async () => {
    const steps = new Set<number>();
    const workflow = recipe([
      denoise,
      combine,
      normalize,
      { type: "export-audio", format: "flac" },
    ]);
    const output = await renderWorkflow(
      { workflow, filePaths: paths, scratch },
      new AbortController().signal,
      (p) => {
        if (p.percent === 100) steps.add(p.step);
      },
    );
    expect(output).toHaveLength(1);
    expect([...steps]).toEqual([1, 2, 3, 4]);
    // Don't retain every intermediate PCM export for the lifetime of a long run.
    const wavs = (await readdir(scratch, { recursive: true }))
      .filter((file) => file.endsWith(".wav"))
      .map((file) => join(scratch, file));
    expect(wavs.sort()).toEqual(paths);
    expect(await info(output[0]!.path)).toMatchObject({
      durationSeconds: 1.5,
      audioSampleRate: 48000,
      audioChannels: 2,
      audioCodec: "flac",
    });
    const decoded = Bun.spawnSync([
      "ffmpeg",
      "-v",
      "error",
      "-i",
      output[0]!.path,
      "-ac",
      "1",
      "-ar",
      "8000",
      "-f",
      "s16le",
      "-",
    ]);
    expect(decoded.exitCode).toBe(0);
    expect(decoded.stdout.subarray(0, 4000).every((v) => v === 0)).toBe(true);
    expect(decoded.stdout.subarray(12000).some((v) => v > 10)).toBe(true);
  }, 20000);

  test("mix overlays inputs and ends with the longest clip", async () => {
    const workflow = recipe([{ type: "combine", mode: "mix" }]);
    const outputs = await renderWorkflow(
      { workflow, filePaths: paths, scratch },
      new AbortController().signal,
      () => {},
    );
    expect(outputs).toHaveLength(1);
    expect((await info(outputs[0]!.path)).durationSeconds).toBeCloseTo(1);
  });

  test("preserves separate inputs without Combine and handles identical basenames", async () => {
    const workflow = recipe([denoise, { type: "export-audio", format: "mp3" }]);
    const output = await renderWorkflow(
      { workflow, filePaths: paths, scratch },
      new AbortController().signal,
      () => {},
    );
    expect(output).toHaveLength(2);
    expect(output[0]!.path).not.toBe(output[1]!.path);
    expect((await info(output[0]!.path)).audioCodec).toBe("mp3");
    expect((await info(output[1]!.path)).durationSeconds).toBeGreaterThan(0.95);
  });

  test("timeline Combine passes Premiere's rendered WAV straight through", async () => {
    const workflow = recipe(
      [{ type: "combine", mode: "append", premiereScope: "selected" }],
      "timeline",
    );
    const outputs = await renderWorkflow(
      { workflow, filePaths: [paths[0]!], scratch, sequenceName: "Cut" },
      new AbortController().signal,
      () => {},
    );
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toEqual({ path: paths[0]!, stem: "Cut_combined", sendToPremiere: false });
  });

  test("preserves hdr-to-sdr video output when audio steps follow", async () => {
    const videoPath = join(scratch, "hdr_clip.mp4");
    const gen = await runProcess("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=160x90:rate=24:duration=0.4",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=0.4",
      "-vf",
      "format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-c:a",
      "aac",
      videoPath,
    ]);
    expect(gen.exitCode).toBe(0);

    const workflow = recipe([
      { ...hdr, encoderPreference: "cpu" },
      denoise,
      { type: "export-audio", format: "flac" },
      send,
    ]);
    const outputs = await renderWorkflow(
      { workflow, filePaths: [videoPath], scratch },
      new AbortController().signal,
      () => {},
    );
    expect(outputs).toHaveLength(2);
    expect(outputs.every((file) => file.sendToPremiere)).toBe(true);
    expect(outputs[0]!.stem).toBe("hdr_clip_sdr");
    expect((await info(outputs[0]!.path)).mediaKind).toBe("video");
    expect(outputs[1]!.stem).toBe("hdr_clip_audio");
    expect((await info(outputs[1]!.path)).audioCodec).toBe("flac");
  }, 20000);

  test("aborting stops the pipeline before later steps run", async () => {
    const controller = new AbortController();
    const workflow = recipe([denoise, normalize]);
    const steps = new Set<number>();
    await expect(
      renderWorkflow({ workflow, filePaths: paths, scratch }, controller.signal, (p) => {
        steps.add(p.step);
        controller.abort();
      }),
    ).rejects.toThrow();
    expect([...steps]).toEqual([1]);
  });
});
