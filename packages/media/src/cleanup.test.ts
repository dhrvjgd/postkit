import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import {
  buildDeepFilterArgs,
  buildSidonArgs,
  CLEANUP_MODELS,
  cleanupMedia,
  deleteCleanupModel,
  detectCrispAsrGpuSupport,
  getAudioCleanupStatus,
  parseCrispAsrBackends,
  resolveCleanupModelsDir,
  resolveCrispAsrRuntimeDir,
  uninstallCrispAsrBinary,
} from "./cleanup.js";
import { runProcess } from "./process.js";
import { testCli, testModelFile } from "./test-cli.js";
import { ToolchainLive } from "./toolchain.js";

describe("audio cleanup", () => {
  let root: string;
  let prevCleanupDir: string | undefined;
  let prevCrispAsrPath: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "postkit-cleanup-test-"));
    prevCleanupDir = process.env["POSTKIT_CLEANUP_DIR"];
    prevCrispAsrPath = process.env["POSTKIT_CRISPASR_PATH"];
    process.env["POSTKIT_CLEANUP_DIR"] = root;
    delete process.env["POSTKIT_CRISPASR_PATH"];
  });

  afterEach(async () => {
    if (prevCleanupDir === undefined) delete process.env["POSTKIT_CLEANUP_DIR"];
    else process.env["POSTKIT_CLEANUP_DIR"] = prevCleanupDir;
    if (prevCrispAsrPath === undefined) delete process.env["POSTKIT_CRISPASR_PATH"];
    else process.env["POSTKIT_CRISPASR_PATH"] = prevCrispAsrPath;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  test("marks DeepFilterNet3 CPU-only and builds expected CLI args", () => {
    const df = CLEANUP_MODELS.find((m) => m.id === "deepfilternet3");
    const sidon = CLEANUP_MODELS.find((m) => m.id === "sidon-v0.1-q8_0");
    expect(df?.cpuOnly).toBe(true);
    expect(sidon?.cpuOnly).toBe(false);

    expect(
      buildDeepFilterArgs({
        inputWavPath: "/tmp/in.wav",
        outputDir: "/tmp/out",
        attenuationDb: 25,
      }),
    ).toEqual(["-D", "-a", "25", "-o", "/tmp/out", "/tmp/in.wav"]);
    expect(
      buildDeepFilterArgs({
        inputWavPath: "/tmp/in.wav",
        outputDir: "/tmp/out",
        attenuationDb: 500,
      }),
    ).toEqual(["-D", "-a", "100", "-o", "/tmp/out", "/tmp/in.wav"]);

    expect(
      buildSidonArgs({
        modelPath: "/m/sidon.gguf",
        inputWavPath: "/tmp/in.wav",
        outputWavPath: "/tmp/out.wav",
        useGpu: true,
        threads: 4,
      }),
    ).toEqual([
      "-m",
      "/m/sidon.gguf",
      "-f",
      "/tmp/in.wav",
      "--s2s",
      "--s2s-output",
      "/tmp/out.wav",
      "-t",
      "4",
    ]);

    expect(
      buildSidonArgs({
        modelPath: "/m/sidon.gguf",
        inputWavPath: "/tmp/in.wav",
        outputWavPath: "/tmp/out.wav",
        useGpu: false,
        threads: 4,
      }),
    ).toContain("-ng");
  });

  test("parses CrispASR --version backend banner and treats it as authoritative over dir entries", async () => {
    expect(
      parseCrispAsrBackends("crispasr 0.8.61 (git 1c8cfaab, Release) [backends: cpu,vulkan]"),
    ).toEqual(["cpu", "vulkan"]);
    expect(parseCrispAsrBackends("crispasr 0.8.61 [backends: cpu, cuda, metal]")).toEqual([
      "cpu",
      "cuda",
      "metal",
    ]);
    expect(parseCrispAsrBackends("no banner here")).toEqual([]);

    const bannerDir = join(root, "banner-cpu");
    await mkdir(bannerDir, { recursive: true });
    const cpuStub = await testCli(
      join(bannerDir, "crispasr"),
      'console.log("crispasr 0.8.61 [backends: cpu]");',
    );
    await writeFile(join(bannerDir, "libggml-cuda.so"), "stub");
    await writeFile(join(bannerDir, "ggml-vulkan.dll"), "stub");

    expect(await detectCrispAsrGpuSupport(cpuStub)).toEqual({
      hasGpu: false,
      gpuLabel: "GPU",
      provider: "cpu",
    });

    const fallbackDir = join(root, "fallback");
    await mkdir(fallbackDir, { recursive: true });
    const noBannerStub = await testCli(
      join(fallbackDir, "crispasr"),
      'console.log("crispasr 0.8.61");',
    );
    await writeFile(join(fallbackDir, "libcudart.so"), "stub");
    await writeFile(join(fallbackDir, "my-vulkan-readme.txt"), "stub");

    expect(await detectCrispAsrGpuSupport(noBannerStub)).toEqual({
      hasGpu: false,
      gpuLabel: "GPU",
      provider: "cpu",
    });

    await writeFile(join(fallbackDir, "libggml-cuda.so"), "stub");
    expect(await detectCrispAsrGpuSupport(noBannerStub)).toEqual({
      hasGpu: true,
      gpuLabel: "GPU (CUDA)",
      provider: "cuda",
    });
  }, 30_000);

  test("rejects device=gpu when CrispASR has no GPU backend", async () => {
    const modelsDir = resolveCleanupModelsDir();
    const runtimeDir = resolveCrispAsrRuntimeDir();
    await mkdir(modelsDir, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });

    const sidon = CLEANUP_MODELS.find((m) => m.id === "sidon-v0.1-q8_0")!;
    await testModelFile(join(modelsDir, sidon.fileName), sidon.sizeBytes);
    await testCli(join(runtimeDir, "crispasr"), 'console.log("crispasr 0.8.61 [backends: cpu]");');

    const wavInput = join(root, "sample.wav");
    const gen = await runProcess("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=0.2",
      wavInput,
    ]);
    expect(gen.exitCode).toBe(0);

    await expect(
      Effect.runPromise(
        cleanupMedia({
          inputPath: wavInput,
          outputDir: root,
          modelId: "sidon-v0.1-q8_0",
          outputFormat: "wav",
          device: "gpu",
        }).pipe(Effect.provide(ToolchainLive)),
      ),
    ).rejects.toThrow("GPU acceleration isn't available yet");
  }, 30_000);

  test("rejects a cleanup output that resolves to the input", async () => {
    const targetCleanPath = join(root, "clip_clean_clean.wav");
    await writeFile(targetCleanPath, "stub");
    const samePathInput = join(root, "clip_clean.wav");
    try {
      await symlink(targetCleanPath, samePathInput);
    } catch (error) {
      // Windows runners may lack the privilege to create file symlinks.
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }
    await expect(
      Effect.runPromise(
        cleanupMedia({
          inputPath: samePathInput,
          outputDir: root,
          modelId: "sidon-v0.1-q8_0",
          outputFormat: "wav",
          device: "cpu",
        }).pipe(Effect.provide(ToolchainLive)),
      ),
    ).rejects.toThrow("same as the input file");
  });

  test("DeepFilter keeps the last 30 ms of a clip after delay compensation", async () => {
    const dir = resolveCleanupModelsDir();
    await mkdir(dir, { recursive: true });
    const model = CLEANUP_MODELS.find((m) => m.id === "deepfilternet3")!;
    // Simulate the CLI dropping 1,440 frames at 48 kHz with -D enabled.
    const binary = await testCli(
      join(dir, model.fileName.replace(/\.exe$/, "")),
      `
      import { join } from "node:path";
      // Platforms without a pinned download (e.g. win32-arm64) probe --help.
      if (process.argv.includes("--help")) process.exit(0);
      const output = join(process.argv[process.argv.indexOf("-o") + 1], "input.wav");
      const result = Bun.spawnSync(["ffmpeg", "-v", "error", "-i", process.argv.at(-1),
        "-af", "areverse,atrim=start_sample=1440,areverse", output]);
      process.exit(result.exitCode);
    `,
    );
    // The fixture is a real platform executable, not the pinned production binary.
    const originalSize = model.sizeBytes;
    Object.assign(model, { sizeBytes: (await stat(binary)).size });
    try {
      const inputPath = join(root, "short.wav");
      const generated = await runProcess("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=r=48000:d=0.12",
        inputPath,
      ]);
      expect(generated.exitCode).toBe(0);
      const result = await Effect.runPromise(
        cleanupMedia({
          inputPath,
          outputDir: root,
          outputFormat: "wav",
          modelId: model.id,
          device: "cpu",
        }).pipe(Effect.provide(ToolchainLive)),
      );
      const decoded = await runProcess("ffmpeg", [
        "-v",
        "error",
        "-i",
        result.outputPath,
        "-f",
        "md5",
        "-",
      ]);
      const reference = await runProcess("ffmpeg", [
        "-v",
        "error",
        "-i",
        inputPath,
        "-f",
        "md5",
        "-",
      ]);
      expect(decoded.exitCode).toBe(0);
      expect(decoded.stdout).toBe(reference.stdout);
    } finally {
      Object.assign(model, { sizeBytes: originalSize });
    }
  }, 30_000);

  test("finishes a verbose cleanup without overwriting existing audio", async () => {
    await mkdir(resolveCleanupModelsDir(), { recursive: true });
    const sidon = CLEANUP_MODELS.find((m) => m.id === "sidon-v0.1-q8_0")!;
    await testModelFile(join(resolveCleanupModelsDir(), sidon.fileName), sidon.sizeBytes);
    process.env["POSTKIT_CRISPASR_PATH"] = await testCli(
      join(root, "sidon"),
      `
      import { copyFileSync } from "node:fs";
      const args = process.argv;
      if (args.includes("--s2s")) {
        await Bun.write(Bun.stdout, Buffer.alloc(2 * 1024 * 1024, 65));
        copyFileSync(args[args.indexOf("-f") + 1], args[args.indexOf("--s2s-output") + 1]);
      }
    `,
    );
    const inputPath = join(root, "voice.wav");
    const original = join(root, "voice_clean.wav");
    await writeFile(original, "keep");
    expect(
      (await runProcess("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=d=0.2", inputPath]))
        .exitCode,
    ).toBe(0);
    const result = await Effect.runPromise(
      cleanupMedia({
        inputPath,
        outputDir: root,
        outputFormat: "wav",
        modelId: sidon.id,
        device: "cpu",
      }).pipe(Effect.provide(ToolchainLive)),
      { signal: AbortSignal.timeout(15_000) },
    );
    expect(result.outputPath).toBe(join(root, "voice_clean (2).wav"));
    expect(await readFile(original, "utf8")).toBe("keep");
    expect((await stat(result.outputPath)).size).toBeGreaterThan(64);
  }, 30_000);

  test("keeps CrispASR runtime when deleting Sidon and allows manual uninstall afterwards", async () => {
    const modelsDir = resolveCleanupModelsDir();
    const runtimeDir = resolveCrispAsrRuntimeDir();
    await mkdir(modelsDir, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });

    const sidon = CLEANUP_MODELS.find((m) => m.id === "sidon-v0.1-q8_0")!;
    const sidonPath = join(modelsDir, sidon.fileName);
    const runtimeFile = join(runtimeDir, "crispasr");
    await testModelFile(sidonPath, sidon.sizeBytes);
    await writeFile(runtimeFile, "stub");

    const before = await Effect.runPromise(getAudioCleanupStatus());
    expect(before.models.find((m) => m.id === "sidon-v0.1-q8_0")?.installed).toBe(true);
    expect(before.models.find((m) => m.id === "deepfilternet3")?.installed).toBe(false);

    // Cannot uninstall CrispASR while Sidon is still present.
    await expect(Effect.runPromise(uninstallCrispAsrBinary())).rejects.toThrow("Sidon");

    // Deleting Sidon leaves the CrispASR runtime directory intact.
    const afterModelDelete = await Effect.runPromise(deleteCleanupModel("sidon-v0.1-q8_0"));
    expect(afterModelDelete.models.find((m) => m.id === "sidon-v0.1-q8_0")?.installed).toBe(false);
    expect((await stat(runtimeFile)).isFile()).toBe(true);

    // Manual uninstall removes the runtime once no Sidon model remains.
    await Effect.runPromise(uninstallCrispAsrBinary());
    expect(await stat(runtimeDir).catch(() => null)).toBeNull();
  });
});
