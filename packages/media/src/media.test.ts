import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Cause, Effect, Exit, Fiber } from "effect";

import {
  convertBatchHdrToSdr,
  convertHdrToSdr,
  type ConvertProgress,
  detectHardwareEncoders,
  getToolchainStatus,
  probeVideo,
  probeVideos,
  probeVideosSettled,
  resolveExistingToolchain,
  resolveManagedBinDir,
  ToolchainLive,
} from "./index.js";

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
    expect(Date.now() - t0).toBeLessThan(100);
    expect(secondStatus.ffmpegPath).toBe(firstStatus.ffmpegPath);
  }, 15_000);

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
  });

  test("converts HDR10 to SDR MP4 with bt709 tags and progress updates", async () => {
    const outPath = join(workDir, "out_sdr.mp4");
    const updates: ConvertProgress[] = [];

    const result = await Effect.runPromise(
      convertHdrToSdr(
        {
          inputPath: hdrInput,
          outputPath: outPath,
          format: "mp4",
          codec: "h264",
          toneMap: "bt.2390",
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
          toneMap: "bt.2390",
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
  }, 15_000);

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
});
