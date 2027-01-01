import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { FUSEALIGN_FILE_NAME } from "./align.js";
import { CLEANUP_MODELS, uninstallCrispAsrBinary } from "./cleanup.js";
import { SEPARATION_MODELS } from "./separate.js";
import { deleteStoredModel, getStorageStatus, isAllowedModelTarget } from "./storage.js";
import { testCli, testModelFile } from "./test-cli.js";
import { uninstallWhisperBinary, WHISPER_MODELS } from "./transcribe.js";

describe("storage management", () => {
  let root: string;
  let whisperDir: string;
  let modelsDir: string;
  let cleanupDir: string;
  let prevWhisperDir: string | undefined;
  let prevSepModelsDir: string | undefined;
  let prevCleanupDir: string | undefined;
  let prevWhisperPath: string | undefined;
  let prevCrispAsrPath: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "postkit-storage-test-"));
    whisperDir = join(root, "whisper");
    modelsDir = join(root, "models");
    cleanupDir = join(root, "cleanup");
    prevWhisperDir = process.env["POSTKIT_WHISPER_DIR"];
    prevSepModelsDir = process.env["POSTKIT_SEPARATION_MODELS_DIR"];
    prevCleanupDir = process.env["POSTKIT_CLEANUP_DIR"];
    prevWhisperPath = process.env["POSTKIT_WHISPER_PATH"];
    prevCrispAsrPath = process.env["POSTKIT_CRISPASR_PATH"];
    process.env["POSTKIT_WHISPER_DIR"] = whisperDir;
    process.env["POSTKIT_SEPARATION_MODELS_DIR"] = join(modelsDir, "uvr");
    process.env["POSTKIT_CLEANUP_DIR"] = cleanupDir;
    delete process.env["POSTKIT_WHISPER_PATH"];
    delete process.env["POSTKIT_CRISPASR_PATH"];
  });

  afterEach(async () => {
    if (prevWhisperDir === undefined) delete process.env["POSTKIT_WHISPER_DIR"];
    else process.env["POSTKIT_WHISPER_DIR"] = prevWhisperDir;
    if (prevSepModelsDir === undefined) delete process.env["POSTKIT_SEPARATION_MODELS_DIR"];
    else process.env["POSTKIT_SEPARATION_MODELS_DIR"] = prevSepModelsDir;
    if (prevCleanupDir === undefined) delete process.env["POSTKIT_CLEANUP_DIR"];
    else process.env["POSTKIT_CLEANUP_DIR"] = prevCleanupDir;
    if (prevWhisperPath === undefined) delete process.env["POSTKIT_WHISPER_PATH"];
    else process.env["POSTKIT_WHISPER_PATH"] = prevWhisperPath;
    if (prevCrispAsrPath === undefined) delete process.env["POSTKIT_CRISPASR_PATH"];
    else process.env["POSTKIT_CRISPASR_PATH"] = prevCrispAsrPath;
    await rm(root, { recursive: true, force: true });
  });

  test("lists known and removed/unlisted models without mixing in runtime binaries or custom env siblings", async () => {
    const whisperModels = join(whisperDir, "models");
    const alignerDir = join(whisperDir, "aligner");
    const alignerRuntime = join(alignerDir, "runtime");
    const whisperRuntime = join(whisperDir, "runtime");
    const uvrDir = join(modelsDir, "uvr");
    const bsRuntime = join(modelsDir, "bsroformer");
    const siblingDir = join(modelsDir, "unrelated-sibling");
    const strayWhisperDir = join(whisperDir, "old-whisper-cache");
    const cleanupModels = join(cleanupDir, "models");
    const crispAsrRuntime = join(cleanupDir, "crispasr");

    await Promise.all([
      mkdir(whisperModels, { recursive: true }),
      mkdir(alignerRuntime, { recursive: true }),
      mkdir(whisperRuntime, { recursive: true }),
      mkdir(uvrDir, { recursive: true }),
      mkdir(bsRuntime, { recursive: true }),
      mkdir(siblingDir, { recursive: true }),
      mkdir(strayWhisperDir, { recursive: true }),
      mkdir(cleanupModels, { recursive: true }),
      mkdir(crispAsrRuntime, { recursive: true }),
    ]);

    const knownWhisper = join(whisperModels, WHISPER_MODELS[0]!.fileName);
    const removedWhisper = join(whisperModels, "old-whisper-v1.bin");
    const knownAligner = join(alignerDir, FUSEALIGN_FILE_NAME);
    const alignerBin = join(alignerRuntime, "fusealign-cli");
    const whisperBin = join(whisperRuntime, "whisper-cli");
    const knownSep = join(uvrDir, SEPARATION_MODELS[0]!.fileName);
    const removedSep = join(uvrDir, "deprecated-stem.onnx");
    const bsBin = join(bsRuntime, "bs_roformer-cli");
    const siblingFile = join(siblingDir, "keep-me.gguf");
    const strayFile = join(strayWhisperDir, "old-model.gguf");
    const dfSpec = CLEANUP_MODELS.find((m) => m.id === "deepfilternet3")!;
    const knownDf = join(cleanupModels, dfSpec.fileName);
    const crispAsrBin = join(crispAsrRuntime, "crispasr");

    await Promise.all([
      writeFile(knownWhisper, Buffer.alloc(4096, 1)),
      writeFile(removedWhisper, Buffer.alloc(1024, 2)),
      writeFile(knownAligner, Buffer.alloc(2048, 3)),
      writeFile(alignerBin, Buffer.alloc(512, 4)),
      writeFile(whisperBin, Buffer.alloc(768, 5)),
      writeFile(knownSep, Buffer.alloc(3072, 6)),
      writeFile(removedSep, Buffer.alloc(1536, 7)),
      writeFile(bsBin, Buffer.alloc(640, 8)),
      writeFile(siblingFile, Buffer.alloc(2560, 9)),
      writeFile(strayFile, Buffer.alloc(2560, 12)),
      writeFile(knownDf, Buffer.alloc(1280, 10)),
      writeFile(crispAsrBin, Buffer.alloc(384, 11)),
    ]);

    const status = await Effect.runPromise(getStorageStatus());
    const byName = new Map(status.models.map((m) => [m.fileName, m]));

    expect(byName.get(dfSpec.fileName)).toMatchObject({
      known: true,
      owner: "audio-cleanup",
      sizeBytes: 1280,
    });
    expect(byName.has("crispasr")).toBe(false);

    expect(byName.get(WHISPER_MODELS[0]!.fileName)).toMatchObject({
      known: true,
      owner: "transcribe",
      sizeBytes: 4096,
    });
    expect(byName.get("old-whisper-v1.bin")).toMatchObject({
      known: false,
      owner: "transcribe",
      sizeBytes: 1024,
    });
    expect(byName.get(FUSEALIGN_FILE_NAME)).toMatchObject({
      known: true,
      owner: "aligner",
      sizeBytes: 2048,
    });
    expect(byName.get(SEPARATION_MODELS[0]!.fileName)).toMatchObject({
      known: true,
      owner: "vocal-separator",
      sizeBytes: 3072,
    });
    expect(byName.get("deprecated-stem.onnx")).toMatchObject({
      known: false,
      owner: "vocal-separator",
      sizeBytes: 1536,
    });
    expect(byName.get("old-whisper-cache")).toMatchObject({
      known: false,
      owner: "other",
      isDirectory: true,
      sizeBytes: 2560,
    });

    // Siblings of a custom POSTKIT_SEPARATION_MODELS_DIR must never be exposed or deletable.
    expect(byName.has("unrelated-sibling")).toBe(false);
    await expect(Effect.runPromise(deleteStoredModel(siblingDir))).rejects.toThrow();
    expect((await stat(siblingFile)).isFile()).toBe(true);

    // Runtime binaries must never show up as models.
    expect(byName.has("runtime")).toBe(false);
    expect(byName.has("bsroformer")).toBe(false);
    expect(byName.has("fusealign-cli")).toBe(false);
    expect(status.totalModelBytes).toBe(4096 + 1024 + 2048 + 3072 + 1536 + 2560 + 1280);
    expect(status.runtimes.find((r) => r.id === "fusealign")?.sizeBytes).toBe(512);
    expect(status.runtimes.find((r) => r.id === "whisper")?.sizeBytes).toBe(768);
    expect(status.runtimes.find((r) => r.id === "crispasr")?.modelCount).toBe(0);

    // Deleting an unlisted folder inside a PostKit dir removes it and updates totals.
    const afterDelete = await Effect.runPromise(deleteStoredModel(strayWhisperDir));
    expect(await stat(strayWhisperDir).catch(() => null)).toBeNull();
    expect(afterDelete.models.some((m) => m.fileName === "old-whisper-cache")).toBe(false);
    expect(afterDelete.totalModelBytes).toBe(4096 + 1024 + 2048 + 3072 + 1536 + 1280);

    // Rejects arbitrary paths, traversal, and protected runtime/root folders.
    const outside = join(root, "outside.bin");
    await writeFile(outside, "keep");
    for (const forbidden of [
      outside,
      join(whisperModels, "..", "..", "outside.bin"),
      alignerRuntime,
      alignerBin,
      uvrDir,
      bsRuntime,
    ]) {
      await expect(Effect.runPromise(deleteStoredModel(forbidden))).rejects.toThrow();
    }
    expect((await stat(outside)).isFile()).toBe(true);
    expect((await stat(alignerBin)).isFile()).toBe(true);
  });

  test("an accidentally linked model folder cannot expose or delete unrelated files", async () => {
    const outside = join(root, "unrelated");
    const models = join(cleanupDir, "models");
    await mkdir(cleanupDir);
    await mkdir(outside);
    await writeFile(join(outside, "project"), "original");
    await symlink(outside, models, "junction");
    const status = await Effect.runPromise(getStorageStatus());
    expect(status.models.some((model) => model.fileName === "project")).toBe(false);
    await expect(Effect.runPromise(deleteStoredModel(join(models, "project")))).rejects.toThrow();
    expect((await stat(join(outside, "project"))).isFile()).toBe(true);
  });

  test("shared model folders preserve each file's owner and runtime dependency", async () => {
    process.env["POSTKIT_CLEANUP_DIR"] = whisperDir;
    const shared = join(whisperDir, "models");
    const whisperRuntime = join(whisperDir, "runtime");
    const crispRuntime = join(whisperDir, "crispasr");
    for (const dir of [shared, whisperRuntime, crispRuntime]) await mkdir(dir, { recursive: true });
    await testCli(join(whisperRuntime, "whisper-cli"), "process.exit(0)");
    await testCli(join(crispRuntime, "crispasr"), 'console.log("[backends: cpu]")');

    const whisper = WHISPER_MODELS[0]!;
    const sidon = CLEANUP_MODELS.find((model) => model.id === "sidon-v0.1-q8_0")!;
    const sidonPath = join(shared, sidon.fileName);
    await testModelFile(join(shared, whisper.fileName), whisper.sizeBytes);
    await testModelFile(sidonPath, sidon.sizeBytes);
    await writeFile(join(shared, "legacy.bin"), "old");

    const status = await Effect.runPromise(getStorageStatus());
    expect(status.models).toHaveLength(3);
    expect(status.totalModelBytes).toBe(whisper.sizeBytes + sidon.sizeBytes + 3);
    const byName = new Map(status.models.map((model) => [model.fileName, model]));
    expect(byName.get(whisper.fileName)).toMatchObject({
      known: true,
      owner: "transcribe",
      ownerLabel: "Transcribe",
      label: whisper.label,
    });
    expect(byName.get(sidon.fileName)).toMatchObject({
      known: true,
      owner: "audio-cleanup",
      ownerLabel: "Audio Cleanup",
      label: sidon.label,
    });
    expect(byName.get("legacy.bin")).toMatchObject({
      known: false,
      label: "legacy.bin",
      owner: "transcribe",
    });
    for (const id of ["whisper", "crispasr"]) {
      expect(status.runtimes.find((runtime) => runtime.id === id)).toMatchObject({
        source: "managed",
        modelCount: 1,
      });
    }
    await expect(Effect.runPromise(uninstallCrispAsrBinary())).rejects.toThrow("Sidon");

    const after = await Effect.runPromise(deleteStoredModel(sidonPath));
    expect(after.totalModelBytes).toBe(whisper.sizeBytes + 3);
    expect(after.runtimes.find((runtime) => runtime.id === "crispasr")).toMatchObject({
      removable: true,
      modelCount: 0,
    });
    expect(after.runtimes.find((runtime) => runtime.id === "whisper")?.modelCount).toBe(1);
    await Effect.runPromise(uninstallCrispAsrBinary());
    await expect(Effect.runPromise(uninstallWhisperBinary())).rejects.toThrow("Whisper");
    expect(await stat(crispRuntime).catch(() => null)).toBeNull();
    expect((await stat(whisperRuntime)).isDirectory()).toBe(true);
  }, 20000);

  test("shared custom storage folders keep every runtime out of the model deletion list", async () => {
    process.env["POSTKIT_CLEANUP_DIR"] = whisperDir;
    process.env["POSTKIT_SEPARATION_MODELS_DIR"] = join(whisperDir, "uvr");
    const folders = ["runtime", "crispasr", "bsroformer"].map((name) => join(whisperDir, name));
    for (const folder of folders) {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, "library"), "keep");
    }
    const status = await Effect.runPromise(getStorageStatus());
    expect(status.models).toEqual([]);
    expect(status.totalRuntimeBytes).toBe(12);
    for (const folder of folders) {
      await expect(Effect.runPromise(deleteStoredModel(folder))).rejects.toThrow();
      expect((await stat(join(folder, "library"))).isFile()).toBe(true);
    }
  });

  test("enforces case-insensitive skipNames and reports managed runtime size when env overrides binary", async () => {
    const roots = [
      {
        dir: join(root, "Whisper"),
        owner: "other" as const,
        skipNames: new Set(["runtime", "models"]),
      },
      {
        dir: join(root, "Whisper", "Models"),
        owner: "transcribe" as const,
      },
    ];
    expect(isAllowedModelTarget(join(root, "whisper", "RUNTIME"), roots, true)).toBe(false);
    expect(isAllowedModelTarget(join(root, "whisper", "MODELS"), roots, true)).toBe(false);
    expect(isAllowedModelTarget(join(root, "whisper", "stray.bin"), roots, true)).toBe(true);

    const whisperRuntime = join(whisperDir, "runtime");
    await mkdir(whisperRuntime, { recursive: true });
    await writeFile(join(whisperRuntime, "whisper-cli"), Buffer.alloc(768, 5));

    process.env["POSTKIT_WHISPER_PATH"] = process.execPath;

    const status = await Effect.runPromise(getStorageStatus());
    const whisperEntry = status.runtimes.find((r) => r.id === "whisper");
    expect(whisperEntry?.source).toBe("env");
    expect(whisperEntry?.sizeBytes).toBe(768);
  });
});
