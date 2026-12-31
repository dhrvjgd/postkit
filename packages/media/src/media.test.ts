import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Cause, Effect, Exit, Fiber } from "effect";

import {
  buildConversionArgs,
  checkLibplaceboSupport,
  convertBatchHdrToSdr,
  convertHdrToSdr,
  type ConvertProgress,
  detectHardwareEncoders,
  escapeFfmpegFilterValue,
  getToolchainStatus,
  isNonRetryableConversionError,
  probeVideo,
  probeVideos,
  probeVideosSettled,
  resolveExistingToolchain,
  resolveManagedBinDir,
  ToolchainLive,
} from "./index.js";
import * as processes from "./process.js";
import { testCli } from "./test-cli.js";

let workDir = "";
let hdrInput = "";
let sdrInput = "";

async function runFfmpeg(args: string[]): Promise<void> {
  const proc = Bun.spawn(["ffmpeg", "-y", ...args], {
    stdout: "ignore",
    stderr: "pipe",
    windowsHide: true,
  });
  const code = await proc.exited;
  if (code !== 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`Test fixture ffmpeg failed (${code}): ${err}`);
  }
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "postkit-media-test-"));
  hdrInput = join(workDir, "sample_hdr10.mp4");
  sdrInput = join(workDir, "sample_sdr.mp4");

  await runFfmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=24:duration=1",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=1",
    "-vf",
    "format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    hdrInput,
  ]);

  await runFfmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=24:duration=0.5",
    "-vf",
    "format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    sdrInput,
  ]);
});

afterAll(async () => {
  if (workDir) {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("@postkit/media", () => {
  test("resolveManagedBinDir honors POSTKIT_BIN_DIR", () => {
    const prev = process.env["POSTKIT_BIN_DIR"];
    process.env["POSTKIT_BIN_DIR"] = "/tmp/custom-postkit-bin";
    try {
      expect(resolveManagedBinDir()).toBe("/tmp/custom-postkit-bin");
    } finally {
      if (prev === undefined) delete process.env["POSTKIT_BIN_DIR"];
      else process.env["POSTKIT_BIN_DIR"] = prev;
    }
  });

  test("resolveExistingToolchain finds local binaries and caches status", async () => {
    const paths = await Effect.runPromise(resolveExistingToolchain());
    expect(paths).not.toBeNull();
    expect(paths?.ffmpegPath).toBeTruthy();
    expect(paths?.ffprobePath).toBeTruthy();

    const firstStatus = await Effect.runPromise(getToolchainStatus());
    expect(firstStatus.ready).toBe(true);

    const t0 = Date.now();
    const secondStatus = await Effect.runPromise(getToolchainStatus());
    expect(Date.now() - t0).toBeLessThan(500);
    expect(secondStatus.ffmpegPath).toBe(firstStatus.ffmpegPath);
  }, 15_000);

  test("parallel items share binary checks within a job and recheck on the next job", async () => {
    const paths = await Effect.runPromise(resolveExistingToolchain());
    const run = spyOn(processes, "runProcessExitCode");
    try {
      const job = Effect.all([probeVideo(hdrInput), probeVideo(sdrInput)], {
        concurrency: 2,
      }).pipe(Effect.provide(ToolchainLive));
      for (const count of [1, 2]) {
        await Effect.runPromise(job);
        for (const path of [paths!.ffmpegPath, paths!.ffprobePath]) {
          const calls = run.mock.calls.filter(
            ([bin, args]) => bin === path && args[0] === "-version",
          );
          expect(calls).toHaveLength(count);
        }
      }
    } finally {
      run.mockRestore();
    }
  });

  test("invalidates libplacebo probe cache when binary changes", async () => {
    const path = join(workDir, "fake-ffmpeg");
    const fakeBin = await testCli(path, "process.exit(1);");
    expect(await Effect.runPromise(checkLibplaceboSupport(fakeBin))).toBe(false);

    // Replace the executable in place. The previous result must not survive.
    await testCli(path, 'console.log("updated binary"); process.exit(0);');
    expect(await Effect.runPromise(checkLibplaceboSupport(fakeBin))).toBe(true);
  }, 30_000);

  test("allows fallback on missing hardware libs/devices while aborting non-retryable I/O errors", () => {
    const missingVaapi = [
      "[CUDA @ 0x563641411c40] Cannot load libcuda.so.1",
      "Device creation failed: -1.",
      "implib-gen: libva-drm.so.2: failed to load library 'libva-drm.so.2' via dlopen: libva-drm.so.2: cannot open shared object file: No such file or directory",
      'ffmpeg: libva-drm.so.2.init.c:122: load_library: Assertion `0 && "Assertion in generated code"\' failed.',
    ].join("\n");
    expect(isNonRetryableConversionError(missingVaapi)).toBe(false);
    expect(
      isNonRetryableConversionError(
        "[AVHWDeviceContext @ 0x1] Failed to open /dev/dri/renderD128: Permission denied.",
      ),
    ).toBe(false);

    expect(
      isNonRetryableConversionError("[in#0 @ 0x1] Error opening input: No such file or directory"),
    ).toBe(true);
    expect(
      isNonRetryableConversionError(
        "[out#0/mp4 @ 0x1] Error opening output /tmp/out.mp4: Permission denied",
      ),
    ).toBe(true);
    expect(isNonRetryableConversionError("No space left on device")).toBe(true);
    expect(isNonRetryableConversionError("moov atom not found")).toBe(true);
  });

  test("rejects identical input and output paths", async () => {
    const exit = await Effect.runPromiseExit(
      convertHdrToSdr({
        inputPath: hdrInput,
        outputPath: hdrInput,
        format: "mp4",
        codec: "h264",
        toneMap: "bt.2390",
        quality: "balanced",
      }).pipe(Effect.provide(ToolchainLive)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
  });

  test("concurrent HDR exports keep existing files and return distinct published paths", async () => {
    const path = join(workDir, "existing.mp4");
    await Bun.write(path, "original");
    const result = await Effect.runPromise(
      convertBatchHdrToSdr({
        concurrency: 2,
        items: ["one", "two"].map((id) => ({
          id,
          inputPath: hdrInput,
          outputPath: path,
          format: "mp4",
          codec: "h264",
          toneMap: "natural",
          quality: "balanced",
          encoderPreference: "cpu",
          preferLibplacebo: false,
        })),
      }).pipe(Effect.provide(ToolchainLive)),
    );
    expect(result.completedCount).toBe(2);
    expect(Bun.file(path).size).toBe(8);
    expect(await Bun.file(path).text()).toBe("original");
    const paths = result.results.flatMap((item) =>
      item.status === "completed" ? [item.result.outputPath] : [],
    );
    expect(paths.sort()).toEqual([
      join(workDir, "existing (2).mp4"),
      join(workDir, "existing (3).mp4"),
    ]);
    for (const file of paths) expect(Bun.file(file).size).toBeGreaterThan(100);
    expect((await readdir(workDir)).filter((name) => name.includes(".postkit-"))).toEqual([]);
  }, 15_000);

  test("probeVideo classifies HDR10 and SDR inputs accurately", async () => {
    const hdrInfo = await Effect.runPromise(
      probeVideo(hdrInput).pipe(Effect.provide(ToolchainLive)),
    );
    expect(hdrInfo.isHdr).toBe(true);
    expect(hdrInfo.hdrType).toBe("pq");
    expect(hdrInfo.colorPrimaries).toBe("bt2020");
    expect(hdrInfo.colorTransfer).toBe("smpte2084");
    expect(hdrInfo.width).toBe(320);
    expect(hdrInfo.height).toBe(180);
    expect(hdrInfo.hasAudio).toBe(true);

    const sdrInfo = await Effect.runPromise(
      probeVideo(sdrInput).pipe(Effect.provide(ToolchainLive)),
    );
    expect(sdrInfo.isHdr).toBe(false);
    expect(sdrInfo.hdrType).toBe("sdr");
    expect(sdrInfo.colorPrimaries).toBe("bt709");

    const bt2020Sdr = join(workDir, "sample_bt2020_sdr.mp4");
    await runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=160x90:rate=24:duration=0.2",
      "-vf",
      "format=yuv420p,setparams=color_primaries=bt2020:color_trc=bt709:colorspace=bt2020nc",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      bt2020Sdr,
    ]);
    const bt2020SdrInfo = await Effect.runPromise(
      probeVideo(bt2020Sdr).pipe(Effect.provide(ToolchainLive)),
    );
    expect(bt2020SdrInfo.isHdr).toBe(false);
    expect(bt2020SdrInfo.hdrType).toBe("sdr");
  });

  test("converts HDR10 to SDR MP4 with bt.2446a, bt709 tags, and progress updates", async () => {
    const outPath = join(workDir, "out_sdr.mp4");
    const updates: ConvertProgress[] = [];

    const result = await Effect.runPromise(
      convertHdrToSdr(
        {
          inputPath: hdrInput,
          outputPath: outPath,
          format: "mp4",
          codec: "h264",
          toneMap: "bt.2446a",
          quality: "balanced",
        },
        (p) => updates.push(p),
      ).pipe(Effect.provide(ToolchainLive)),
    );

    expect(result.outputPath).toBe(outPath);
    expect(updates.length).toBeGreaterThan(0);

    const outInfo = await Effect.runPromise(
      probeVideo(outPath).pipe(Effect.provide(ToolchainLive)),
    );
    expect(outInfo.isHdr).toBe(false);
    expect(outInfo.colorPrimaries).toBe("bt709");
    expect(outInfo.colorTransfer).toBe("bt709");
    expect(outInfo.colorSpace).toBe("bt709");
    expect(outInfo.pixelFormat).toBe("yuv420p");
    expect(outInfo.hasAudio).toBe(true);
  }, 15_000);

  test("converts HDR10 to SDR MP4 with H.265 (HEVC) and bt709 tags (CPU)", async () => {
    const hevcOut = join(workDir, "out_sdr_hevc.mp4");

    const result = await Effect.runPromise(
      convertHdrToSdr({
        inputPath: hdrInput,
        outputPath: hevcOut,
        format: "mp4",
        codec: "h265",
        encoderPreference: "cpu",
        toneMap: "hable",
        quality: "low",
        preferLibplacebo: false,
      }).pipe(Effect.provide(ToolchainLive)),
    );

    expect(result.outputPath).toBe(hevcOut);
    expect(result.videoEncoder).toBe("libx265");
    const outInfo = await Effect.runPromise(
      probeVideo(hevcOut).pipe(Effect.provide(ToolchainLive)),
    );
    expect(outInfo.codecName).toBe("hevc");
    expect(outInfo.isHdr).toBe(false);
    expect(outInfo.colorPrimaries).toBe("bt709");
    expect(outInfo.colorTransfer).toBe("bt709");
    expect(outInfo.pixelFormat).toBe("yuv420p");
  }, 15_000);

  test("uses each detected GPU hardware encoder on host", async () => {
    const paths = await Effect.runPromise(resolveExistingToolchain());
    const encoders = await Effect.runPromise(detectHardwareEncoders(paths!.ffmpegPath));
    if (encoders.length === 0) return;

    for (const hw of encoders) {
      if (!hw.h264) continue;
      const gpuOut = join(workDir, `out_sdr_${hw.backend}.mp4`);
      const result = await Effect.runPromise(
        convertHdrToSdr({
          inputPath: hdrInput,
          outputPath: gpuOut,
          format: "mp4",
          codec: "h264",
          encoderPreference: hw.backend,
          toneMap: "bt.2446a",
          quality: "balanced",
        }).pipe(Effect.provide(ToolchainLive)),
      );

      expect(result.videoEncoder).toBe(hw.h264);
      const outInfo = await Effect.runPromise(
        probeVideo(gpuOut).pipe(Effect.provide(ToolchainLive)),
      );
      expect(outInfo.isHdr).toBe(false);
      expect(outInfo.colorPrimaries).toBe("bt709");
      expect(outInfo.colorTransfer).toBe("bt709");
    }
  }, 15_000);

  test("converts HDR10 to SDR MKV and MOV ProRes via CPU zscale fallback", async () => {
    const mkvOut = join(workDir, "out_sdr.mkv");
    const movOut = join(workDir, "out_sdr.mov");

    const mkvRes = await Effect.runPromise(
      convertHdrToSdr({
        inputPath: hdrInput,
        outputPath: mkvOut,
        format: "mkv",
        codec: "h264",
        toneMap: "hable",
        quality: "low",
        preferLibplacebo: false,
      }).pipe(Effect.provide(ToolchainLive)),
    );
    expect(mkvRes.engineUsed).toBe("zscale");

    const mkvInfo = await Effect.runPromise(probeVideo(mkvOut).pipe(Effect.provide(ToolchainLive)));
    expect(mkvInfo.isHdr).toBe(false);
    expect(mkvInfo.colorPrimaries).toBe("bt709");
    expect(mkvInfo.colorTransfer).toBe("bt709");

    const movRes = await Effect.runPromise(
      convertHdrToSdr({
        inputPath: hdrInput,
        outputPath: movOut,
        format: "mov",
        codec: "prores",
        toneMap: "mobius",
        quality: "balanced",
        preferLibplacebo: false,
      }).pipe(Effect.provide(ToolchainLive)),
    );
    expect(movRes.engineUsed).toBe("zscale");

    const movInfo = await Effect.runPromise(probeVideo(movOut).pipe(Effect.provide(ToolchainLive)));
    expect(movInfo.codecName).toBe("prores");
    expect(movInfo.pixelFormat).toBe("yuv422p10le");
    expect(movInfo.colorPrimaries).toBe("bt709");

    const losslessOut = join(workDir, "out_sdr_lossless.mp4");
    const losslessRes = await Effect.runPromise(
      convertHdrToSdr({
        inputPath: hdrInput,
        outputPath: losslessOut,
        format: "mp4",
        codec: "h265",
        encoderPreference: "cpu",
        toneMap: "hable",
        quality: "lossless",
        preferLibplacebo: false,
      }).pipe(Effect.provide(ToolchainLive)),
    );
    expect(losslessRes.videoEncoder).toBe("libx265");
    const losslessInfo = await Effect.runPromise(
      probeVideo(losslessOut).pipe(Effect.provide(ToolchainLive)),
    );
    expect(losslessInfo.isHdr).toBe(false);
    expect(losslessInfo.colorPrimaries).toBe("bt709");
  }, 45_000);

  test("interrupting conversion fiber cancels ffmpeg immediately and cleans temp files", async () => {
    const cancelDir = join(workDir, "cancel-check");
    const longHdr = join(workDir, "long_hdr10.mp4");
    const outPath = join(cancelDir, "cancelled.mp4");

    await runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=30:duration=20",
      "-vf",
      "format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      longHdr,
    ]);

    let sawProgress = false;
    let observedExit: Exit.Exit<unknown, unknown> | null = null;
    const fiber = Effect.runFork(
      convertHdrToSdr(
        {
          inputPath: longHdr,
          outputPath: outPath,
          format: "mp4",
          codec: "h264",
          encoderPreference: "cpu",
          toneMap: "bt.2390",
          quality: "high",
          preferLibplacebo: false,
        },
        () => {
          sawProgress = true;
        },
      ).pipe(Effect.provide(ToolchainLive)),
    );
    fiber.addObserver((exit) => {
      observedExit = exit;
    });

    const waitDeadline = Date.now() + 5000;
    while (!sawProgress && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    const interruptStart = Date.now();
    await Effect.runPromise(Fiber.interrupt(fiber));
    const interruptElapsedMs = Date.now() - interruptStart;

    expect(observedExit).not.toBeNull();
    const finalExit = observedExit as Exit.Exit<unknown, unknown> | null;
    if (finalExit && Exit.isFailure(finalExit)) {
      expect(Cause.hasInterruptsOnly(finalExit.cause)).toBe(true);
    } else {
      throw new Error("Expected interrupted failure exit");
    }
    expect(interruptElapsedMs).toBeLessThan(1000);

    const entries = await readdir(cancelDir).catch(() => []);
    expect(entries).toEqual([]);
  }, 15_000);

  test("converts batch concurrently with per-file configs and isolates failures", async () => {
    const batchDir = join(workDir, "batch-run");
    const out1 = join(batchDir, "one_sdr.mp4");
    const out2 = join(batchDir, "two_sdr.mov");
    const badInput = join(workDir, "does-not-exist.mp4");
    const badOut = join(batchDir, "bad_sdr.mp4");

    const probed = await Effect.runPromise(
      probeVideos([hdrInput, sdrInput]).pipe(Effect.provide(ToolchainLive)),
    );
    expect(probed).toHaveLength(2);

    const settled = await Effect.runPromise(
      probeVideosSettled([hdrInput, badInput, sdrInput]).pipe(Effect.provide(ToolchainLive)),
    );
    expect(settled).toHaveLength(3);
    expect(settled[0]?.ok).toBe(true);
    expect(settled[1]?.ok).toBe(false);
    expect(settled[2]?.ok).toBe(true);

    const imgPath = join(workDir, "still.png");
    const audioPath = join(workDir, "audio.wav");
    await runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=64x64:d=0.04",
      "-frames:v",
      "1",
      imgPath,
    ]);
    await runFfmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.2", audioPath]);

    const nonVideoSettled = await Effect.runPromise(
      probeVideosSettled([imgPath, audioPath, hdrInput]).pipe(Effect.provide(ToolchainLive)),
    );
    expect(nonVideoSettled).toHaveLength(3);
    expect(nonVideoSettled[0]?.ok).toBe(false);
    expect(nonVideoSettled[1]?.ok).toBe(false);
    expect(nonVideoSettled[2]?.ok).toBe(true);

    const startedIds: string[] = [];
    const completedIds: string[] = [];
    const failedIds: string[] = [];

    const batchRes = await Effect.runPromise(
      convertBatchHdrToSdr(
        {
          items: [
            {
              id: "a",
              inputPath: hdrInput,
              outputPath: out1,
              format: "mp4",
              codec: "h264",
              encoderPreference: "cpu",
              toneMap: "hable",
              quality: "low",
              preferLibplacebo: false,
            },
            {
              id: "b",
              inputPath: badInput,
              outputPath: badOut,
              format: "mp4",
              codec: "h264",
              encoderPreference: "cpu",
              toneMap: "hable",
              quality: "low",
              preferLibplacebo: false,
            },
            {
              id: "c",
              inputPath: hdrInput,
              outputPath: out2,
              format: "mov",
              codec: "prores",
              encoderPreference: "cpu",
              toneMap: "mobius",
              quality: "balanced",
              preferLibplacebo: false,
            },
          ],
          concurrency: 2,
        },
        {
          onItemStart: (id) => startedIds.push(id),
          onItemComplete: (id) => completedIds.push(id),
          onItemError: (id) => failedIds.push(id),
        },
      ).pipe(Effect.provide(ToolchainLive)),
    );

    expect(startedIds).toEqual(["a", "b", "c"]);
    expect(completedIds.sort()).toEqual(["a", "c"]);
    expect(failedIds).toEqual(["b"]);
    expect(batchRes.completedCount).toBe(2);
    expect(batchRes.failedCount).toBe(1);

    const [out1Info, out2Info] = await Effect.runPromise(
      probeVideos([out1, out2]).pipe(Effect.provide(ToolchainLive)),
    );
    expect(out1Info?.codecName).toBe("h264");
    expect(out1Info?.isHdr).toBe(false);
    expect(out1Info?.colorPrimaries).toBe("bt709");
    expect(out2Info?.codecName).toBe("prores");
    expect(out2Info?.colorPrimaries).toBe("bt709");
  }, 15_000);

  test("interrupting multifiber batch cancels all active fibers immediately", async () => {
    const cancelBatchDir = join(workDir, "cancel-batch");
    const longHdr = join(workDir, "long_hdr10.mp4");

    let activeProgressCount = 0;
    const seenItems = new Set<string>();

    const fiber = Effect.runFork(
      convertBatchHdrToSdr(
        {
          items: [
            {
              id: "1",
              inputPath: longHdr,
              outputPath: join(cancelBatchDir, "1.mp4"),
              format: "mp4",
              codec: "h264",
              encoderPreference: "cpu",
              toneMap: "hable",
              quality: "high",
              preferLibplacebo: false,
            },
            {
              id: "2",
              inputPath: longHdr,
              outputPath: join(cancelBatchDir, "2.mp4"),
              format: "mp4",
              codec: "h264",
              encoderPreference: "cpu",
              toneMap: "hable",
              quality: "high",
              preferLibplacebo: false,
            },
          ],
          concurrency: 2,
        },
        {
          onItemProgress: (id) => {
            seenItems.add(id);
            activeProgressCount++;
          },
        },
      ).pipe(Effect.provide(ToolchainLive)),
    );

    const deadline = Date.now() + 5000;
    while ((seenItems.size < 2 || activeProgressCount < 2) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    const interruptStart = Date.now();
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(Date.now() - interruptStart).toBeLessThan(1000);

    const leftover = await readdir(cancelBatchDir).catch(() => []);
    expect(leftover).toEqual([]);
  }, 15_000);

  test("extracts device, software, capture date, and stream specs", async () => {
    const movInput = join(workDir, "iphone_sample.mov");
    await runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=30:duration=0.5",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=0.5",
      "-vf",
      "format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-c:a",
      "aac",
      "-movflags",
      "use_metadata_tags",
      "-metadata",
      "com.apple.quicktime.make=Apple",
      "-metadata",
      "com.apple.quicktime.model=iPhone 15 Pro",
      "-metadata",
      "com.apple.quicktime.software=17.5.1",
      "-metadata",
      "creation_time=2025-05-01T14:30:00Z",
      movInput,
    ]);

    const info = await Effect.runPromise(probeVideo(movInput).pipe(Effect.provide(ToolchainLive)));
    expect(info.device).toBe("Apple iPhone 15 Pro");
    expect(info.software).toBe("17.5.1");
    expect(info.capturedAt).toContain("2025-05-01");
    expect(info.bitDepth).toBe(10);
    expect(info.containerFormat).toBe("MOV");
    expect(info.bitrateBps).toBeGreaterThan(0);
    expect(info.audioChannels).toBeGreaterThan(0);
    expect(info.audioSampleRate).toBeGreaterThan(0);
    expect(info.hdrType).toBe("hlg");
  });

  test("strips HDR10 mastering display and MaxCLL side data from SDR outputs", async () => {
    const hdrMastered = join(workDir, "hdr10_mastered.mp4");
    const sdrHevcOut = join(workDir, "hdr10_mastered_sdr_hevc.mp4");

    await runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=24:duration=0.25",
      "-vf",
      "format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv",
      "-c:v",
      "libx265",
      "-preset",
      "ultrafast",
      "-x265-params",
      "crf=20:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50):max-cll=1000,500",
      hdrMastered,
    ]);

    const probeFirstFrameSideData = async (filePath: string): Promise<string[]> => {
      const proc = Bun.spawn(
        [
          "ffprobe",
          "-v",
          "quiet",
          "-print_format",
          "json",
          "-show_streams",
          "-show_frames",
          "-read_intervals",
          "%+#1",
          "-select_streams",
          "v:0",
          filePath,
        ],
        { stdout: "pipe", stderr: "pipe", windowsHide: true },
      );
      const text = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      const parsed = JSON.parse(text) as {
        streams?: Array<{ side_data_list?: Array<{ side_data_type?: string }> }>;
        frames?: Array<{ side_data_list?: Array<{ side_data_type?: string }> }>;
      };
      const streamTypes = (parsed.streams?.[0]?.side_data_list ?? []).map(
        (s) => s.side_data_type ?? "",
      );
      const frameTypes = (parsed.frames?.[0]?.side_data_list ?? []).map(
        (s) => s.side_data_type ?? "",
      );
      return [...streamTypes, ...frameTypes];
    };

    const srcSideData = await probeFirstFrameSideData(hdrMastered);
    expect(srcSideData.some((t) => t.toLowerCase().includes("mastering display"))).toBe(true);
    expect(srcSideData.some((t) => t.toLowerCase().includes("content light"))).toBe(true);

    await Effect.runPromise(
      convertHdrToSdr({
        inputPath: hdrMastered,
        outputPath: sdrHevcOut,
        format: "mp4",
        codec: "h265",
        encoderPreference: "cpu",
        toneMap: "bt.2446a",
        quality: "balanced",
      }).pipe(Effect.provide(ToolchainLive)),
    );

    const outInfo = await Effect.runPromise(
      probeVideo(sdrHevcOut).pipe(Effect.provide(ToolchainLive)),
    );
    expect(outInfo.isHdr).toBe(false);
    expect(outInfo.hdrType).toBe("sdr");
    expect(outInfo.hdrPeakNits).toBeNull();
    expect(outInfo.colorPrimaries).toBe("bt709");
    expect(outInfo.colorTransfer).toBe("bt709");

    const outSideData = await probeFirstFrameSideData(sdrHevcOut);
    expect(outSideData.some((t) => t.toLowerCase().includes("mastering display"))).toBe(false);
    expect(outSideData.some((t) => t.toLowerCase().includes("content light"))).toBe(false);
  }, 15_000);

  test("calibrates HLG diffuse white accurately on both libplacebo and CPU zscale", async () => {
    const hlgBars = join(workDir, "hlg_diffuse_and_peak.mp4");
    const placeboOut = join(workDir, "hlg_placebo_bt2446a.mp4");
    const splineOut = join(workDir, "hlg_placebo_spline.mp4");
    const zscaleOut = join(workDir, "hlg_zscale.mp4");

    // Left half: 75% HLG diffuse white (64 + 0.75 * 876 = 721, ~203 nits)
    // Right half: 100% HLG peak highlight (940, 1000 nits)
    await runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=160x90:r=24:d=0.2",
      "-vf",
      "format=yuv420p10le,geq=lum='if(lt(X\\,80)\\,721\\,940)':cb='512':cr='512',setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv",
      "-c:v",
      "libx265",
      "-preset",
      "ultrafast",
      "-crf",
      "4",
      "-color_primaries",
      "bt2020",
      "-color_trc",
      "arib-std-b67",
      "-colorspace",
      "bt2020nc",
      "-color_range",
      "tv",
      hlgBars,
    ]);

    const readDiffuseY = async (filePath: string): Promise<number> => {
      const proc = Bun.spawn(
        [
          "ffmpeg",
          "-v",
          "error",
          "-i",
          filePath,
          "-frames:v",
          "1",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "yuv420p",
          "-",
        ],
        { stdout: "pipe", stderr: "pipe", windowsHide: true },
      );
      const buf = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
      expect(await proc.exited).toBe(0);
      return buf[45 * 160 + 40]!;
    };

    const status = await Effect.runPromise(getToolchainStatus());
    if (status.hasLibplacebo) {
      await Effect.runPromise(
        convertHdrToSdr({
          inputPath: hlgBars,
          outputPath: placeboOut,
          format: "mp4",
          codec: "h264",
          encoderPreference: "cpu",
          toneMap: "bt.2446a",
          quality: "high",
        }).pipe(Effect.provide(ToolchainLive)),
      );
      const bt2446aY = await readDiffuseY(placeboOut);
      expect(bt2446aY).toBeGreaterThanOrEqual(140);
      expect(bt2446aY).toBeLessThanOrEqual(175);

      await Effect.runPromise(
        convertHdrToSdr({
          inputPath: hlgBars,
          outputPath: splineOut,
          format: "mp4",
          codec: "h264",
          encoderPreference: "cpu",
          toneMap: "spline",
          quality: "high",
        }).pipe(Effect.provide(ToolchainLive)),
      );
      const splineY = await readDiffuseY(splineOut);
      expect(splineY).toBeGreaterThanOrEqual(135);
      expect(splineY).toBeLessThanOrEqual(175);
    }

    await Effect.runPromise(
      convertHdrToSdr({
        inputPath: hlgBars,
        outputPath: zscaleOut,
        format: "mp4",
        codec: "h264",
        encoderPreference: "cpu",
        toneMap: "bt.2446a",
        quality: "high",
        preferLibplacebo: false,
      }).pipe(Effect.provide(ToolchainLive)),
    );
    const zscaleY = await readDiffuseY(zscaleOut);
    expect(zscaleY).toBeGreaterThanOrEqual(140);
    expect(zscaleY).toBeLessThanOrEqual(175);
  }, 15_000);

  test("preserves white level when normalizing SDR inputs on CPU zscale path", async () => {
    const whiteSdr = join(workDir, "white_sdr.mp4");
    const normOut = join(workDir, "white_sdr_normalized.mp4");

    await runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=c=white:s=160x90:r=24:d=0.2",
      "-vf",
      "format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
      "-c:v",
      "libx264",
      "-crf",
      "1",
      "-color_primaries",
      "bt709",
      "-color_trc",
      "bt709",
      "-colorspace",
      "bt709",
      "-color_range",
      "tv",
      whiteSdr,
    ]);

    const res = await Effect.runPromise(
      convertHdrToSdr({
        inputPath: whiteSdr,
        outputPath: normOut,
        format: "mp4",
        codec: "h264",
        encoderPreference: "cpu",
        toneMap: "bt.2446a",
        quality: "high",
        preferLibplacebo: false,
      }).pipe(Effect.provide(ToolchainLive)),
    );
    expect(res.engineUsed).toBe("zscale");

    const proc = Bun.spawn(
      [
        "ffmpeg",
        "-v",
        "error",
        "-i",
        normOut,
        "-frames:v",
        "1",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "yuv420p",
        "-",
      ],
      { stdout: "pipe", stderr: "pipe", windowsHide: true },
    );
    const buf = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
    expect(await proc.exited).toBe(0);
    expect(buf[45 * 160 + 80]).toBeGreaterThanOrEqual(230);
  }, 15_000);

  test("escapeFfmpegFilterValue escapes cross-platform paths and skips natural shader on SDR inputs", async () => {
    const escaped = escapeFfmpegFilterValue(
      "C:\\Users\\O'Brien\\AppData\\Local\\Temp\\hook,[1]=a;b.hook",
    );
    expect(escaped).toContain("C\\\\:");
    expect(escaped).toContain("O\\\\\\'Brien");
    expect(escaped).toContain("\\,");
    expect(escaped).toContain("\\=a\\;b");

    const [hdrMedia, sdrMedia] = await Effect.runPromise(
      Effect.all([probeVideo(hdrInput), probeVideo(sdrInput)]).pipe(Effect.provide(ToolchainLive)),
    );

    const basePlan = {
      encoderName: "libx264",
      pixFmt: "yuv420p",
      inputPrefixArgs: [],
      videoArgs: ["-c:v", "libx264", "-crf", "20", "-pix_fmt", "yuv420p"],
    };
    const hdrArgs = buildConversionArgs(
      {
        inputPath: hdrInput,
        outputPath: join(workDir, "dummy_hdr.mp4"),
        format: "mp4",
        codec: "h264",
        toneMap: "natural",
        quality: "balanced",
        encoderPreference: "cpu",
      },
      hdrMedia,
      "libplacebo",
      basePlan,
      join(workDir, "dummy_hdr.tmp.mp4"),
    );
    const hdrVf = hdrArgs[hdrArgs.indexOf("-vf") + 1] ?? "";
    expect(hdrVf).toContain("custom_shader_path=");
    expect(hdrVf).toContain("apply_dolbyvision=0");
    expect(hdrVf).toContain("gamut_mode=clip");
    expect(hdrVf).toContain("contrast_recovery=0");
    expect(hdrVf).toContain("film_strength=0");
    expect(hdrVf).toContain("sidedata=mode=delete");

    const sdrArgs = buildConversionArgs(
      {
        inputPath: sdrInput,
        outputPath: join(workDir, "dummy_sdr.mp4"),
        format: "mp4",
        codec: "h264",
        toneMap: "natural",
        quality: "balanced",
        encoderPreference: "cpu",
      },
      sdrMedia,
      "libplacebo",
      basePlan,
      join(workDir, "dummy_sdr.tmp.mp4"),
    );
    const sdrVf = sdrArgs[sdrArgs.indexOf("-vf") + 1] ?? "";
    expect(sdrVf).not.toContain("custom_shader_path=");
    expect(sdrVf).toContain("tonemapping=clip");
  });

  test("natural preset preserves 100-nit midtones and highlight headroom across PQ-1000 and PQ-4000", async () => {
    const status = await Effect.runPromise(
      getToolchainStatus().pipe(Effect.provide(ToolchainLive)),
    );
    const pqOetfCode10 = (nits: number) => {
      const y = nits / 10000;
      const m1 = 2610 / 16384;
      const m2 = (2523 / 4096) * 128;
      const c1 = 3424 / 4096;
      const c2 = (2413 / 4096) * 32;
      const c3 = (2392 / 4096) * 32;
      const ym1 = y ** m1;
      const pq = ((c1 + c2 * ym1) / (1 + c3 * ym1)) ** m2;
      return Math.round(64 + 876 * pq);
    };

    const w = 192;
    const h = 64;
    const readLumaSamples = async (videoPath: string) => {
      const proc = Bun.spawn(
        [
          "ffmpeg",
          "-v",
          "error",
          "-i",
          videoPath,
          "-frames:v",
          "1",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "yuv420p",
          "-",
        ],
        { stdout: "pipe", stderr: "pipe", windowsHide: true },
      );
      const buf = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
      expect(await proc.exited).toBe(0);
      return {
        y100: buf[32 * w + 32]!,
        y203: buf[32 * w + 96]!,
        ypeak: buf[32 * w + 160]!,
      };
    };

    const engines: Array<{ label: string; preferLibplacebo: boolean }> = [
      { label: "cpu", preferLibplacebo: false },
    ];
    if (status.hasLibplacebo) {
      engines.unshift({ label: "gpu", preferLibplacebo: true });
    }

    for (const engine of engines) {
      const results: Record<number, { y100: number; y203: number; ypeak: number }> = {};
      for (const peakNits of [1000, 4000]) {
        const srcPq = join(workDir, `natural_pq_${peakNits}_${engine.label}.mkv`);
        const yPlane = new Uint16Array(w * h);
        const zones = [100, 203, peakNits];
        for (let row = 0; row < h; row++) {
          for (let col = 0; col < w; col++) {
            yPlane[row * w + col] = pqOetfCode10(zones[Math.floor(col / 64)]!);
          }
        }
        const uvPlane = new Uint16Array((w / 2) * (h / 2)).fill(512);
        const rawBuf = Buffer.concat([
          Buffer.from(yPlane.buffer),
          Buffer.from(uvPlane.buffer),
          Buffer.from(uvPlane.buffer),
        ]);
        const gen = Bun.spawn(
          [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "yuv420p10le",
            "-s",
            `${w}x${h}`,
            "-color_primaries",
            "bt2020",
            "-color_trc",
            "smpte2084",
            "-colorspace",
            "bt2020nc",
            "-color_range",
            "tv",
            "-i",
            "-",
            "-c:v",
            "libx265",
            "-x265-params",
            `lossless=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:range=limited:max-cll=${peakNits},400:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(${peakNits * 10000},50)`,
            srcPq,
          ],
          { stdin: rawBuf, stdout: "ignore", stderr: "pipe", windowsHide: true },
        );
        expect(await gen.exited).toBe(0);

        const outPath = join(workDir, `natural_pq_${peakNits}_${engine.label}_out.mp4`);
        const res = await Effect.runPromise(
          convertHdrToSdr({
            inputPath: srcPq,
            outputPath: outPath,
            format: "mp4",
            codec: "h264",
            encoderPreference: "cpu",
            toneMap: "natural",
            quality: "high",
            preferLibplacebo: engine.preferLibplacebo,
          }).pipe(Effect.provide(ToolchainLive)),
        );
        expect(res.engineUsed).toBe(engine.preferLibplacebo ? "libplacebo" : "zscale");
        const probed = await Effect.runPromise(
          probeVideo(outPath).pipe(Effect.provide(ToolchainLive)),
        );
        expect(probed.isHdr).toBe(false);
        expect(probed.colorTransfer).toBe("bt709");

        const luma = await readLumaSamples(outPath);
        expect(luma.y100).toBeGreaterThanOrEqual(110);
        expect(luma.y100).toBeLessThanOrEqual(138);
        expect(luma.y203).toBeGreaterThan(luma.y100);
        expect(luma.ypeak).toBeGreaterThan(luma.y203);
        expect(luma.ypeak).toBeLessThanOrEqual(236);
        results[peakNits] = luma;
      }

      // Diffuse 100-nit and 203-nit levels must remain consistent across peak mastering metadata.
      expect(Math.abs(results[1000]!.y100 - results[4000]!.y100)).toBeLessThanOrEqual(2);
      expect(Math.abs(results[1000]!.y203 - results[4000]!.y203)).toBeLessThanOrEqual(2);
    }
  }, 25_000);

  test("natural preset preserves warm highlight saturation without bleaching toward white", async () => {
    const status = await Effect.runPromise(
      getToolchainStatus().pipe(Effect.provide(ToolchainLive)),
    );
    const warmHdr = join(workDir, "warm_highlight_pq.mkv");
    await runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=64x64:d=0.2",
      "-vf",
      "format=gbrpf32le,geq=r='2.664':g='2.024':b='0.994',setparams=color_primaries=bt709:color_trc=linear,zscale=p=bt2020:t=smpte2084:m=bt2020nc:r=tv:npl=203,format=yuv420p10le",
      "-c:v",
      "libx265",
      "-x265-params",
      "lossless=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:range=limited",
      warmHdr,
    ]);

    const engines: Array<{ label: string; preferLibplacebo: boolean }> = [
      { label: "cpu", preferLibplacebo: false },
    ];
    if (status.hasLibplacebo) {
      engines.unshift({ label: "gpu", preferLibplacebo: true });
    }

    for (const engine of engines) {
      const outPath = join(workDir, `warm_highlight_${engine.label}.mp4`);
      await Effect.runPromise(
        convertHdrToSdr({
          inputPath: warmHdr,
          outputPath: outPath,
          format: "mp4",
          codec: "h264",
          encoderPreference: "cpu",
          toneMap: "natural",
          quality: "high",
          preferLibplacebo: engine.preferLibplacebo,
        }).pipe(Effect.provide(ToolchainLive)),
      );

      const proc = Bun.spawn(
        [
          "ffmpeg",
          "-v",
          "error",
          "-i",
          outPath,
          "-frames:v",
          "1",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "-",
        ],
        { stdout: "pipe", stderr: "pipe", windowsHide: true },
      );
      const rgb = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
      expect(await proc.exited).toBe(0);
      const center = (32 * 64 + 32) * 3;
      const r = rgb[center]!;
      const g = rgb[center + 1]!;
      const b = rgb[center + 2]!;
      expect(r).toBeGreaterThan(g);
      expect(g).toBeGreaterThan(b);
      // Both GPU (R-B ~94) and CPU (R-B ~68) preserve warm highlight chroma without bleaching.
      expect(r - b).toBeGreaterThanOrEqual(65);
    }
  }, 15_000);
});
