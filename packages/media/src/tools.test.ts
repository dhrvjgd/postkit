import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import {
  alignStandardCaptionSegments,
  alignWordsWithFuseAlign,
  buildBsRoformerArgs,
  buildEncodeAudioArgs,
  buildExtractAudioForTranscribeArgs,
  buildExtractStereoWavArgs,
  buildFuseAlignArgs,
  buildFuseAlignBatchArgs,
  buildRemuxDualTrackArgs,
  buildRemuxInstrumentalArgs,
  buildWhisperCliArgs,
  encodeWavFloat32Stereo,
  encodeWavPcm16Mono,
  findQuietestSplitSec,
  formatSrt,
  formatSrtTimestamp,
  formatTxt,
  formatVtt,
  formatVttTimestamp,
  groupWordsIntoShortSegments,
  HINGLISH_NASAL_SPELLING_MAP,
  isTranscriptFilePath,
  makeTimingsGapless,
  normalizeHinglishNasalSpellings,
  parseBsRoformerProgress,
  parseFuseAlignOutput,
  parseTranscriptFileContent,
  parseWavFloat32Stereo,
  parseWavPcm16Mono,
  parseWhisperJsonOutput,
  planFuseAlignChunks,
  probeMedia,
  probeMediaSettled,
  resolveBsRoformerStemPath,
  resolveRequestedStems,
  SEPARATION_MODELS,
  stitchFuseAlignChunkResults,
  subtractStereoTracks,
  ToolchainLive,
  WHISPER_MODELS,
} from "./index.js";
import { testCli } from "./test-cli.js";

let workDir = "";
let audioFixture = "";
let videoFixture = "";

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "postkit-tools-test-"));
  audioFixture = join(workDir, "voice.wav");
  videoFixture = join(workDir, "clip.mp4");

  const run = async (args: string[]) => {
    const proc = Bun.spawn(["ffmpeg", "-y", ...args], {
      stdout: "ignore",
      stderr: "pipe",
      windowsHide: true,
    });
    const code = await proc.exited;
    if (code !== 0) {
      throw new Error(await new Response(proc.stderr).text());
    }
  };

  await run(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.4", audioFixture]);
  await run([
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=160x90:rate=24:duration=0.3",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=0.3",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    videoFixture,
  ]);
});

afterAll(async () => {
  if (workDir) {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("probeMedia", () => {
  test("classifies audio-only and video files cleanly", async () => {
    const audioInfo = await Effect.runPromise(
      probeMedia(audioFixture).pipe(Effect.provide(ToolchainLive)),
    );
    expect(audioInfo.mediaKind).toBe("audio");
    expect(audioInfo.hasAudio).toBe(true);
    expect(audioInfo.width).toBe(0);

    const videoInfo = await Effect.runPromise(
      probeMedia(videoFixture).pipe(Effect.provide(ToolchainLive)),
    );
    expect(videoInfo.mediaKind).toBe("video");
    expect(videoInfo.hasAudio).toBe(true);
    expect(videoInfo.width).toBe(160);

    const settled = await Effect.runPromise(
      probeMediaSettled([audioFixture, videoFixture]).pipe(Effect.provide(ToolchainLive)),
    );
    expect(settled.every((s) => s.ok)).toBe(true);
  });
});

describe("transcribe helpers", () => {
  test("audio extraction args strip video, subtitles, and data streams", () => {
    const args = buildExtractAudioForTranscribeArgs("/in/video.mkv", "/tmp/out.wav");
    expect(args).toContain("-vn");
    expect(args).toContain("-sn");
    expect(args).toContain("-dn");
    expect(args).toContain("16000");
    expect(args).toContain("pcm_s16le");
  });

  test("builds whisper CLI args for CPU and GPU device selection", () => {
    const cpuArgs = buildWhisperCliArgs({
      modelPath: "/m/model.bin",
      wavPath: "/tmp/in.wav",
      outputPrefix: "/tmp/out",
      language: "en",
      useGpu: false,
      threads: 8,
    });
    expect(cpuArgs).toContain("-ng");
    expect(cpuArgs).not.toContain("-dev");
    expect(cpuArgs).toContain("-t");
    expect(cpuArgs).toContain("8");

    const gpuArgs = buildWhisperCliArgs({
      modelPath: "/m/model.bin",
      wavPath: "/tmp/in.wav",
      outputPrefix: "/tmp/out",
      language: "auto",
      translateToEnglish: true,
      useGpu: true,
      threads: 8,
      deviceIndex: 0,
      captionMode: "word",
      dtwPreset: "large.v3.turbo",
    });
    expect(gpuArgs).toContain("-dev");
    expect(gpuArgs).toContain("0");
    expect(gpuArgs).not.toContain("-ng");
    expect(gpuArgs).toContain("-tr");
    expect(gpuArgs).toContain("-ml");
    expect(gpuArgs).toContain("1");
    expect(gpuArgs).toContain("-sow");
    expect(gpuArgs).toContain("-dtw");
    expect(gpuArgs).toContain("large.v3.turbo");
    expect(gpuArgs).toContain("-nfa");

    const shortArgs = buildWhisperCliArgs({
      modelPath: "/m/model.bin",
      wavPath: "/tmp/in.wav",
      outputPrefix: "/tmp/out",
      language: "en",
      useGpu: false,
      captionMode: "short",
    });
    expect(shortArgs).toContain("-ml");
    expect(shortArgs).toContain("24");
    expect(shortArgs).toContain("-sow");

    const hinglishModel = WHISPER_MODELS.find((m) => m.id === "hindi2hinglish-apex-q8_0");
    expect(hinglishModel).toBeDefined();
    expect(hinglishModel?.languages).toBe("hinglish");
    expect(hinglishModel?.forcedLanguage).toBe("en");
    expect(hinglishModel?.supportsTranslation).toBe(false);
    expect(WHISPER_MODELS.map((m) => m.id)).toEqual([
      "large-v3-turbo-q5_0",
      "hindi2hinglish-apex-q8_0",
    ]);
  });

  test("formats SRT, VTT, TXT and parses whisper JSON output with word tokens", () => {
    expect(formatSrtTimestamp(3_723_045)).toBe("01:02:03,045");
    expect(formatVttTimestamp(3_723_045)).toBe("01:02:03.045");

    const parsed = parseWhisperJsonOutput(
      JSON.stringify({
        result: { language: "en" },
        transcription: [
          {
            offsets: { from: 0, to: 1500 },
            text: " Hello world. ",
            tokens: [
              { text: "[_BEG_]", offsets: { from: 0, to: 0 }, t_dtw: -1 },
              { text: " Hel", offsets: { from: 100, to: 300 }, t_dtw: 12 },
              { text: "lo", offsets: { from: 300, to: 500 }, t_dtw: 25 },
              { text: " world", offsets: { from: 600, to: 1100 }, t_dtw: 62 },
              { text: ".", offsets: { from: 1100, to: 1150 }, t_dtw: 110 },
              { text: "[_TT_75]", offsets: { from: 1500, to: 1500 }, t_dtw: -1 },
            ],
          },
          { offsets: { from: 1500, to: 3000 }, text: "   " },
          { offsets: { from: 1500, to: 3200 }, text: "Testing audio only." },
        ],
      }),
    );

    expect(parsed.language).toBe("en");
    expect(parsed.segments).toHaveLength(2);
    expect(parsed.text).toBe("Hello world. Testing audio only.");
    expect(parsed.words).toEqual([
      { word: "Hello", startMs: 120, endMs: 450 },
      { word: "world.", startMs: 620, endMs: 1100 },
    ]);

    expect(parsed.segmentWordRanges).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 2 },
    ]);
    const fixed = [
      { word: "Hello", startMs: 160, endMs: 500 },
      { word: "world.", startMs: 700, endMs: 1250 },
    ];
    const all = new Set([0, 1]);
    const adjusted = alignStandardCaptionSegments(
      parsed.segments,
      parsed.words,
      fixed,
      parsed.segmentWordRanges,
      all,
    );
    expect(adjusted).toEqual([
      { startMs: 160, endMs: 1250, text: "Hello world." },
      parsed.segments[1]!,
    ]);
    for (const incomplete of [new Set<number>(), new Set([0]), new Set([1])]) {
      expect(
        alignStandardCaptionSegments(
          parsed.segments,
          parsed.words,
          fixed,
          parsed.segmentWordRanges,
          incomplete,
        ),
      ).toEqual(parsed.segments);
    }
    for (const invalid of [
      fixed.slice(0, 1),
      [fixed[0]!, { ...fixed[1]!, word: "wrong" }],
      [{ ...fixed[0]!, startMs: NaN }, fixed[1]!],
      [fixed[0]!, { ...fixed[1]!, endMs: 2000 }],
    ]) {
      expect(
        alignStandardCaptionSegments(
          parsed.segments,
          parsed.words,
          invalid,
          parsed.segmentWordRanges,
          all,
        ),
      ).toEqual(parsed.segments);
    }
    expect(formatSrt(adjusted)).toContain("00:00:00,160 --> 00:00:01,250");
    const srt = formatSrt(parsed.segments);
    expect(srt).toContain("00:00:00,000 --> 00:00:01,500");
    expect(srt).toContain("2\n00:00:01,500 --> 00:00:03,200");

    const vtt = formatVtt(parsed.segments);
    expect(vtt.startsWith("WEBVTT\n\n")).toBe(true);
    expect(vtt).toContain("00:00:00.000 --> 00:00:01.500");

    expect(formatTxt(parsed.segments)).toBe("Hello world. Testing audio only.\n");
  });

  test("clamps <40ms inter-word gaps without overlapping the next word", () => {
    const parsed = parseWhisperJsonOutput(
      JSON.stringify({
        result: { language: "en" },
        transcription: [
          {
            offsets: { from: 0, to: 1000 },
            text: "a b c",
            tokens: [
              { text: " a", offsets: { from: 100, to: 400 }, t_dtw: 10 },
              { text: " b", offsets: { from: 120, to: 400 }, t_dtw: -1 },
              { text: " c", offsets: { from: 135, to: 300 }, t_dtw: 14 },
            ],
          },
        ],
      }),
    );
    expect(parsed.words).toHaveLength(3);
    expect(parsed.words[0]!.endMs).toBeLessThanOrEqual(parsed.words[1]!.startMs);
    expect(parsed.words[1]!.endMs).toBeLessThanOrEqual(parsed.words[2]!.startMs);
  });
});

describe("stem separator helpers", () => {
  test("float32 stereo WAV encode/parse round-trips identically", () => {
    const left = new Float32Array([0, 0.25, -0.5, 0.99]);
    const right = new Float32Array([0.1, -0.25, 0.75, -0.9]);
    const buf = encodeWavFloat32Stereo(left, right, 44100);
    const decoded = parseWavFloat32Stereo(buf);
    expect(decoded.sampleRate).toBe(44100);
    expect(decoded.left.length).toBe(4);
    for (let i = 0; i < 4; i++) {
      expect(decoded.left[i]!).toBeCloseTo(left[i]!, 6);
      expect(decoded.right[i]!).toBeCloseTo(right[i]!, 6);
    }
  });

  test("builds stereo extract, encode, and video remux FFmpeg args", () => {
    expect(buildExtractStereoWavArgs("/in/a.mp4", "/tmp/m.wav")).toContain("pcm_f32le");
    expect(buildEncodeAudioArgs("/tmp/v.wav", "/out/v.flac", "flac")).toContain("flac");
    expect(buildEncodeAudioArgs("/tmp/v.wav", "/out/v.mp3", "mp3")).toContain("libmp3lame");
    const instRemux = buildRemuxInstrumentalArgs("/in/a.mp4", "/tmp/i.wav", "/out/a.mkv");
    expect(instRemux).toContain("copy");
    const dualRemux = buildRemuxDualTrackArgs(
      "/in/a.mp4",
      "/tmp/v.wav",
      "/tmp/i.wav",
      "/out/a.mkv",
    );
    expect(dualRemux).toContain("title=Vocals");
    expect(dualRemux).toContain("title=Instrumental");
  });

  test("exposes BSRoformer.cpp GGUF models in exact order with stem resolution", () => {
    expect(SEPARATION_MODELS.map((m) => m.id)).toEqual([
      "bs-roformer-anvuew",
      "melband-roformer-deux",
      "bs-roformer-sw-6stem",
    ]);
    expect(SEPARATION_MODELS.map((m) => m.stemCount)).toEqual([2, 2, 6]);

    const sw6 = SEPARATION_MODELS.find((m) => m.id === "bs-roformer-sw-6stem")!;
    expect(sw6.url).toContain("FractalSurfer/BS-RoFormer-SW-6stem");
    expect(sw6.ggufStemOrder).toEqual(["bass", "drums", "other", "vocals", "guitar", "piano"]);
    expect(resolveRequestedStems(sw6, { mode: "both" })).toEqual([
      "vocals",
      "drums",
      "bass",
      "guitar",
      "piano",
      "other",
    ]);
    expect(
      resolveRequestedStems(sw6, {
        mode: "both",
        selectedStems: ["vocals", "guitar", "instrumental"],
      }),
    ).toEqual(["vocals", "guitar"]);
    expect(resolveRequestedStems(sw6, { mode: "instrumental" })).toEqual([
      "drums",
      "bass",
      "guitar",
      "piano",
      "other",
    ]);
  });

  test("BSRoformer.cpp CLI helpers build args, parse progress, resolve stems, and derive instrumental", () => {
    expect(
      buildBsRoformerArgs({
        modelPath: "/m/model.gguf",
        inputWavPath: "/tmp/in.wav",
        outputWavPath: "/tmp/out.wav",
        chunkSize: 573300,
        overlap: 2,
      }),
    ).toEqual([
      "/m/model.gguf",
      "/tmp/in.wav",
      "/tmp/out.wav",
      "--chunk-size",
      "573300",
      "--overlap",
      "2",
    ]);

    expect(parseBsRoformerProgress("[===========>       ] 36 %")).toBe(36);
    expect(parseBsRoformerProgress("Loading model...")).toBeNull();

    expect(resolveBsRoformerStemPath("/tmp/bsr_out.wav", 0, 1)).toBe("/tmp/bsr_out.wav");
    expect(resolveBsRoformerStemPath("/tmp/bsr_out.wav", 0, 2)).toBe("/tmp/bsr_out_stem_0.wav");
    expect(resolveBsRoformerStemPath("/tmp/bsr_out.wav", 3, 6)).toBe("/tmp/bsr_out_stem_3.wav");

    const inst = subtractStereoTracks(
      new Float32Array([0.8, -0.5]),
      new Float32Array([0.3, 0.2]),
      new Float32Array([0.5, -0.2]),
      new Float32Array([0.1, 0.4]),
    );
    expect(inst.L[0]!).toBeCloseTo(0.3, 5);
    expect(inst.L[1]!).toBeCloseTo(-0.3, 5);
    expect(inst.R[0]!).toBeCloseTo(0.2, 5);
    expect(inst.R[1]!).toBeCloseTo(-0.2, 5);
  });

  test("rejects truncated WAV fmt chunks in both parsers", () => {
    const truncated = Buffer.alloc(24);
    truncated.write("RIFF", 0, "ascii");
    truncated.writeUInt32LE(16, 4);
    truncated.write("WAVE", 8, "ascii");
    truncated.write("fmt ", 12, "ascii");
    truncated.writeUInt32LE(16, 16);
    expect(() => parseWavFloat32Stereo(truncated)).toThrow(/Truncated WAV fmt chunk/);
    expect(() => parseWavPcm16Mono(truncated)).toThrow(/Truncated WAV fmt chunk/);
  });

  test("buildEncodeAudioArgs supports 24-bit WAV output when requested", () => {
    expect(buildEncodeAudioArgs("/tmp/v.wav", "/out/v.wav", "wav")).toContain("pcm_s16le");
    expect(buildEncodeAudioArgs("/tmp/v.wav", "/out/v.wav", "wav", 24)).toContain("pcm_s24le");
  });
});

describe("FuseAlign v2 forced aligner helpers", () => {
  test("builds fusealign-cli args with --tokens and optional --anchors", () => {
    const args = buildFuseAlignArgs({
      modelPath: "/m/fusealign.gguf",
      wavPath: "/tmp/in.wav",
      words: ["Monochromatic", "लुक्स", "aap"],
      threads: 6,
    });
    expect(args).toEqual([
      "-m",
      "/m/fusealign.gguf",
      "-a",
      "/tmp/in.wav",
      "--tokens",
      JSON.stringify(["Monochromatic", "लुक्स", "aap"]),
      "-d",
      "auto",
      "-t",
      "6",
    ]);

    const anchored = buildFuseAlignArgs({
      modelPath: "/m/fusealign.gguf",
      wavPath: "/tmp/in.wav",
      words: ["hello"],
      anchorsPath: "/tmp/anchors.json",
      threads: 4,
    });
    expect(anchored).toContain("--anchors");
    expect(anchored).toContain("/tmp/anchors.json");
  });

  test("parses fusealign-cli single-mode JSON array into integer milliseconds", () => {
    const words = parseFuseAlignOutput(
      JSON.stringify([
        { word: "Monochromatic", start: 0.007, end: 0.732, presence: 1.0, placed: true },
        { word: "looks", start: 0.732, end: 1.406, presence: 0.999, placed: true },
        { word: "aap", start: 1.673, end: 1.882, presence: 0.999, placed: true },
      ]),
    );
    expect(words).toEqual([
      { word: "Monochromatic", startMs: 7, endMs: 732 },
      { word: "looks", startMs: 732, endMs: 1406 },
      { word: "aap", startMs: 1673, endMs: 1882 },
    ]);
  });

  test("groupWordsIntoShortSegments splits on length, punctuation, and long pauses", () => {
    const cues = groupWordsIntoShortSegments(
      [
        { word: "Hello", startMs: 0, endMs: 300 },
        { word: "world.", startMs: 320, endMs: 700 },
        { word: "Next", startMs: 800, endMs: 1000 },
        { word: "line", startMs: 1900, endMs: 2200 },
      ],
      24,
      600,
    );
    expect(cues).toEqual([
      { startMs: 0, endMs: 700, text: "Hello world." },
      { startMs: 800, endMs: 1000, text: "Next" },
      { startMs: 1900, endMs: 2200, text: "line" },
    ]);

    expect(
      groupWordsIntoShortSegments(
        [
          { word: "नमस्ते।", startMs: 0, endMs: 400 },
          { word: "दोस्त", startMs: 420, endMs: 800 },
        ],
        40,
        600,
      ),
    ).toEqual([
      { startMs: 0, endMs: 400, text: "नमस्ते।" },
      { startMs: 420, endMs: 800, text: "दोस्त" },
    ]);
  });

  test("alignWordsWithFuseAlign checks duration from WAV, rejects partial batch failures, and honors abort", async () => {
    const dir = await mkdtemp(join(tmpdir(), "postkit-align-test-"));
    try {
      const sr = 16000;
      const wavPath = join(dir, "long.wav");
      const samples = new Int16Array(sr * 30);
      await Bun.write(wavPath, encodeWavPcm16Mono(samples, sr));

      const scriptPath = await testCli(
        join(dir, "fake-align"),
        `
        import { writeFileSync } from "node:fs";
        if (!process.argv.includes("--batch")) process.exit(1);
        writeFileSync(process.argv[process.argv.indexOf("-o") + 1], JSON.stringify({
          clip_id: "chunk-0", words: [{word: "hi", start: 0, end: 0.5}],
        }));
        console.error("batch crashed");
        process.exit(2);
      `,
      );

      const words = [
        { word: "hello", startMs: 0, endMs: 500 },
        { word: "world", startMs: 15000, endMs: 15500 },
        { word: "end", startMs: 29000, endMs: 29500 },
      ];

      // durationSeconds: 0 falls back to 30s WAV header -> triggers --batch path -> fails on exit 2 even with partial JSONL.
      await expect(
        alignWordsWithFuseAlign({
          binaryPath: scriptPath,
          modelPath: join(dir, "m.gguf"),
          wavPath,
          tempDir: dir,
          words,
          durationSeconds: 0,
        }),
      ).rejects.toThrow("batch crashed");

      const controller = new AbortController();
      controller.abort(new Error("Cancelled before reading audio"));
      await expect(
        alignWordsWithFuseAlign({
          binaryPath: scriptPath,
          modelPath: join(dir, "m.gguf"),
          wavPath: join(dir, "never-opened.wav"),
          tempDir: dir,
          words,
          durationSeconds: 30,
          signal: controller.signal,
        }),
      ).rejects.toThrow("Cancelled before reading audio");
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);

  test("makeTimingsGapless snaps each endMs to the next startMs", () => {
    expect(
      makeTimingsGapless([
        { word: "Hello", startMs: 100, endMs: 320 },
        { word: "world", startMs: 650, endMs: 900 },
        { word: "again", startMs: 850, endMs: 1200 },
      ]),
    ).toEqual([
      { word: "Hello", startMs: 100, endMs: 650 },
      { word: "world", startMs: 650, endMs: 850 },
      { word: "again", startMs: 850, endMs: 1200 },
    ]);
    expect(makeTimingsGapless([{ startMs: 0, endMs: 500, text: "Only" }])).toEqual([
      { startMs: 0, endMs: 500, text: "Only" },
    ]);
  });

  test("normalizeHinglishNasalSpellings maps all entries, preserves case, and respects word boundaries", () => {
    for (const [from, to] of Object.entries(HINGLISH_NASAL_SPELLING_MAP)) {
      expect(normalizeHinglishNasalSpellings(from)).toBe(to);
      expect(normalizeHinglishNasalSpellings(from[0]!.toUpperCase() + from.slice(1))).toBe(
        to[0]!.toUpperCase() + to.slice(1),
      );
      expect(normalizeHinglishNasalSpellings(from.toUpperCase())).toBe(to.toUpperCase());
    }
    expect(normalizeHinglishNasalSpellings("Hain, nahin! Chain mein?")).toBe(
      "Hai, nahi! Chain me?",
    );
    expect(normalizeHinglishNasalSpellings("KYUNKI hoon, poochhein aur haarein.")).toBe(
      "KYUKI hoon, puche aur hare.",
    );
    expect(normalizeHinglishNasalSpellings("mein2 foo_hain यह hain")).toBe("mein2 foo_hain यह hai");
  });

  test("long-form pre-chunking keeps every chunk <= 28s, snaps to silence, and stitches by core", () => {
    const sr = 16000;
    const totalSec = 65;
    const samples = new Int16Array(sr * totalSec);
    // Loud tone everywhere except a quiet gap around 24.5s..25.5s.
    for (let i = 0; i < samples.length; i++) {
      const t = i / sr;
      samples[i] = t >= 24.5 && t <= 25.5 ? 0 : Math.round(Math.sin(2 * Math.PI * 220 * t) * 12000);
    }

    // Round-trip mono 16-bit PCM WAV helper.
    const wav = encodeWavPcm16Mono(samples.subarray(0, 8000), sr);
    const parsedWav = parseWavPcm16Mono(wav);
    expect(parsedWav.sampleRate).toBe(sr);
    expect(parsedWav.samples.length).toBe(8000);
    expect(parsedWav.samples[100]).toBe(samples[100]);

    // Silence snapper lands squarely inside the quiet gap.
    const cut = findQuietestSplitSec(samples, sr, 23, 27, 23.5);
    expect(cut).toBeGreaterThanOrEqual(24.5);
    expect(cut).toBeLessThanOrEqual(25.5);

    // Build multilingual Devanagari + Hinglish word list spanning 65 s.
    const words = Array.from({ length: 65 }, (_, i) => ({
      word: i % 2 === 0 ? "शब्द" : "word",
      startMs: i * 1000,
      endMs: i * 1000 + 700,
    }));
    const plans = planFuseAlignChunks(words, samples, sr);
    expect(plans.length).toBeGreaterThanOrEqual(3);
    for (const p of plans) {
      expect(p.windowEndSec - p.windowStartSec).toBeLessThanOrEqual(28.01);
      expect(p.coreEndIdx).toBeGreaterThan(p.coreStartIdx);
      expect(p.wordStartIdx).toBeLessThanOrEqual(p.coreStartIdx);
      expect(p.wordEndIdx).toBeGreaterThanOrEqual(p.coreEndIdx);
    }

    // Verify batch CLI args.
    expect(
      buildFuseAlignBatchArgs({
        modelPath: "/m/f.gguf",
        inputJsonlPath: "/tmp/in.jsonl",
        outputJsonlPath: "/tmp/out.jsonl",
        threads: 4,
      }),
    ).toEqual([
      "-m",
      "/m/f.gguf",
      "--batch",
      "/tmp/in.jsonl",
      "-o",
      "/tmp/out.jsonl",
      "-d",
      "auto",
      "-t",
      "4",
    ]);

    // Verify core-priority stitching shifts timestamps accurately.
    const fakeResults = new Map<string, typeof words>();
    for (const p of plans) {
      const offsetMs = Math.round(p.windowStartSec * 1000);
      fakeResults.set(
        p.id,
        words.slice(p.wordStartIdx, p.wordEndIdx).map((w, j) => {
          const globalIdx = p.wordStartIdx + j;
          const isCore = globalIdx >= p.coreStartIdx && globalIdx < p.coreEndIdx;
          const shift = isCore ? 50 : 900; // core prediction differs visibly from context
          return {
            word: w.word,
            startMs: Math.max(0, w.startMs + shift - offsetMs),
            endMs: Math.max(1, w.endMs + shift - offsetMs),
          };
        }),
      );
    }
    const stitched = stitchFuseAlignChunkResults(words, plans, fakeResults);
    expect(stitched).toHaveLength(words.length);
    for (let i = 0; i < words.length; i++) {
      expect(stitched[i]!.startMs).toBe(words[i]!.startMs + 50);
      expect(stitched[i]!.endMs).toBe(words[i]!.endMs + 50);
    }
  });
});

describe("transcript file parser", () => {
  test("detects transcript extensions and parses SRT, VTT, JSON, and TXT", () => {
    expect(isTranscriptFilePath("/a/b/clip.srt")).toBe(true);
    expect(isTranscriptFilePath("/a/b/clip.VTT")).toBe(true);
    expect(isTranscriptFilePath("/a/b/clip.json")).toBe(true);
    expect(isTranscriptFilePath("/a/b/clip.txt")).toBe(true);
    expect(isTranscriptFilePath("/a/b/clip.mp3")).toBe(false);

    const srt = parseTranscriptFileContent(
      "/a/clip.srt",
      "1\r\n00:00:00,120 --> 00:00:00,450\r\nHello\r\n\r\n2\r\n00:00:01,000 --> 00:00:01,500\r\nworld!\r\n",
    );
    expect(srt.format).toBe("srt");
    expect(srt.segments).toEqual([
      { startMs: 120, endMs: 450, text: "Hello" },
      { startMs: 1000, endMs: 1500, text: "world!" },
    ]);
    expect(srt.text).toBe("Hello world!");

    const vtt = parseTranscriptFileContent(
      "/a/clip.vtt",
      [
        "WEBVTT - My Title",
        "",
        "STYLE",
        "::cue { color: white; }",
        "/* 00:00:00.000 --> 00:00:01.000 */",
        "",
        "REGION",
        "id:r1",
        "00:00:00.000 --> 00:00:01.000",
        "",
        "NOTE",
        "ignored block 00:00:00.000 --> 00:00:01.000",
        "still ignored",
        "",
        "00:00:00.200 --> 00:00:00.800",
        "Haan bhai",
        "",
      ].join("\n"),
    );
    expect(vtt.format).toBe("vtt");
    expect(vtt.segments).toEqual([{ startMs: 200, endMs: 800, text: "Haan bhai" }]);

    const json = parseTranscriptFileContent(
      "/a/clip.json",
      JSON.stringify({
        language: "hinglish",
        captionMode: "word",
        text: "Monochromatic looks",
        segments: [{ startMs: 0, endMs: 400, text: "Monochromatic" }],
      }),
    );
    expect(json.language).toBe("hinglish");
    expect(json.captionMode).toBe("word");
    expect(json.segments).toHaveLength(1);

    const txt = parseTranscriptFileContent("/a/clip.txt", "  Plain text  \n");
    expect(txt.format).toBe("txt");
    expect(txt.text).toBe("Plain text");
    expect(txt.segments).toEqual([{ startMs: 0, endMs: 0, text: "Plain text" }]);
  });
});
