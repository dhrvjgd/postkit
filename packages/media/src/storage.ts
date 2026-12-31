import { lstat, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { Effect } from "effect";

import {
  getAudioCleanupStatus,
  resolveCleanupDir,
  resolveCleanupModelsDir,
  resolveCrispAsrRuntimeDir,
} from "./cleanup.js";
import { ConversionError } from "./errors.js";
import {
  getVocalSeparatorStatus,
  resolveBsRoformerRuntimeDir,
  resolveSeparationModelsDir,
} from "./separate.js";
import {
  getTranscribeStatus,
  resolveAlignerDir,
  resolveAlignerRuntimeDir,
  resolveWhisperDir,
  resolveWhisperModelsDir,
  resolveWhisperRuntimeDir,
} from "./transcribe.js";
import type {
  AudioCleanupStatus,
  StorageOwner,
  StorageRuntimeEntry,
  StorageStatus,
  StoredModelEntry,
  TranscribeStatus,
  VocalSeparatorStatus,
} from "./types.js";

const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

export function normalizeStorageName(name: string, caseInsensitive = CASE_INSENSITIVE_FS): string {
  return caseInsensitive ? name.toLowerCase() : name;
}

function normalizeStoragePath(filePath: string, caseInsensitive = CASE_INSENSITIVE_FS): string {
  return normalizeStorageName(resolve(filePath), caseInsensitive);
}

function isSameOrInsidePath(candidate: string, ancestor: string): boolean {
  const rel = relative(ancestor, candidate);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function pathsOverlap(a: string, b: string): boolean {
  return isSameOrInsidePath(a, b) || isSameOrInsidePath(b, a);
}

function resolveDefaultModelsRoot(): string {
  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"] || join(homedir(), "AppData", "Local");
    return join(localAppData, "postkit", "models");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "postkit", "models");
  }
  const xdgData = process.env["XDG_DATA_HOME"] || join(homedir(), ".local", "share");
  return join(xdgData, "postkit", "models");
}

export interface StorageScanRoot {
  readonly dir: string;
  readonly owner: StorageOwner;
  readonly skipNames?: ReadonlySet<string>;
}

const ownerLabels: Record<StorageOwner, string> = {
  transcribe: "Transcribe",
  aligner: "FuseAlign",
  "vocal-separator": "Stem Separator",
  "audio-cleanup": "Audio Cleanup",
  other: "Other",
};

type KnownModel = Pick<StoredModelEntry, "owner" | "label">;

// Scan each folder once, but resolve ownership by the full path reported by each tool.
// A partial download still has a known label. Only installed models need a runtime.
function modelInventory(
  transcribe: TranscribeStatus,
  separator: VocalSeparatorStatus,
  cleanup: AudioCleanupStatus,
) {
  const byPath = new Map<string, KnownModel>();
  const counts = { whisper: 0, bsroformer: 0, crispasr: 0, fusealign: 0 };
  function add(
    model: { filePath: string; label: string; installed: boolean },
    owner: StorageOwner,
    runtime?: StorageRuntimeEntry["id"],
  ) {
    byPath.set(normalizeStoragePath(model.filePath), { owner, label: model.label });
    if (model.installed && runtime) counts[runtime]++;
  }

  for (const model of transcribe.models) add(model, "transcribe", "whisper");
  if (transcribe.aligner) add(transcribe.aligner, "aligner", "fusealign");
  for (const model of separator.models) add(model, "vocal-separator", "bsroformer");
  for (const model of cleanup.models) {
    add(model, "audio-cleanup", model.id === "sidon-v0.1-q8_0" ? "crispasr" : undefined);
  }
  return { byPath, counts };
}

function hasSkipName(
  skipNames: ReadonlySet<string> | undefined,
  name: string,
  caseInsensitive = CASE_INSENSITIVE_FS,
): boolean {
  if (!skipNames || skipNames.size === 0) return false;
  const target = normalizeStorageName(name, caseInsensitive);
  for (const skipped of skipNames) {
    if (normalizeStorageName(skipped, caseInsensitive) === target) return true;
  }
  return false;
}

function buildScanRoots(): StorageScanRoot[] {
  const whisperDir = resolveWhisperDir();
  const whisperModelsDir = resolveWhisperModelsDir();
  const alignerDir = resolveAlignerDir();
  const separationModelsDir = resolveSeparationModelsDir();
  const cleanupDir = resolveCleanupDir();
  const cleanupModelsDir = resolveCleanupModelsDir();

  const defaultModelsRoot = resolveDefaultModelsRoot();
  const normDefaultModelsRoot = normalizeStoragePath(defaultModelsRoot);
  const normSeparationModelsDir = normalizeStoragePath(separationModelsDir);
  const normWhisperDir = normalizeStoragePath(whisperDir);
  const normCleanupDir = normalizeStoragePath(cleanupDir);
  const sepInsideDefaultRoot = isSameOrInsidePath(normSeparationModelsDir, normDefaultModelsRoot);
  const defaultModelsRootDisjoint =
    !pathsOverlap(normDefaultModelsRoot, normWhisperDir) &&
    !pathsOverlap(normDefaultModelsRoot, normCleanupDir);

  const roots: StorageScanRoot[] = [
    { dir: whisperModelsDir, owner: "transcribe" },
    { dir: alignerDir, owner: "aligner", skipNames: new Set(["runtime"]) },
    { dir: separationModelsDir, owner: "vocal-separator" },
    { dir: cleanupModelsDir, owner: "audio-cleanup" },
  ];

  // Never derive a deletable scan root via dirname() on an arbitrary env-overridden models dir.
  if (sepInsideDefaultRoot && defaultModelsRootDisjoint) {
    const skipNames = new Set(["uvr", "bsroformer"]);
    const relSep = relative(normDefaultModelsRoot, normSeparationModelsDir);
    if (relSep && !relSep.startsWith("..") && !isAbsolute(relSep)) {
      const topSegment = relSep.split(/[\\/]/)[0];
      if (topSegment) skipNames.add(topSegment);
    }
    roots.push({
      dir: defaultModelsRoot,
      owner: "other",
      skipNames,
    });
  }

  roots.push(
    {
      dir: whisperDir,
      owner: "other",
      skipNames: new Set(["models", "runtime", "aligner"]),
    },
    {
      dir: cleanupDir,
      owner: "other",
      skipNames: new Set(["models", "crispasr"]),
    },
  );

  // Overrides can make several tools share a directory. Protect the actual runtime
  // locations even when the root retained below belongs to a different tool.
  const runtimes = [
    resolveWhisperRuntimeDir(),
    resolveAlignerRuntimeDir(),
    resolveBsRoformerRuntimeDir(),
    resolveCrispAsrRuntimeDir(),
  ].map((dir) => normalizeStoragePath(dir));
  const result = new Map<string, StorageScanRoot>();
  for (const root of roots) {
    const key = normalizeStoragePath(root.dir);
    if (runtimes.some((dir) => isSameOrInsidePath(key, dir))) continue;
    // Preserve the original fallback owner for unlisted files and every tool's exclusions.
    const previous = result.get(key);
    const skipNames = new Set([...(previous?.skipNames ?? []), ...(root.skipNames ?? [])]);
    for (const dir of runtimes) {
      if (isSameOrInsidePath(dir, key)) skipNames.add(relative(key, dir).split(sep)[0]!);
    }
    result.set(key, { ...(previous ?? root), skipNames });
  }
  return [...result.values()];
}

async function measureEntrySize(
  targetPath: string,
): Promise<{ sizeBytes: number; isDirectory: boolean } | null> {
  let info;
  try {
    info = await lstat(targetPath);
  } catch {
    return null;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    return { sizeBytes: info.size, isDirectory: false };
  }
  let total = 0;
  let entries;
  try {
    entries = await readdir(targetPath, { withFileTypes: true });
  } catch {
    return { sizeBytes: 0, isDirectory: true };
  }
  for (const entry of entries) {
    const child = await measureEntrySize(join(targetPath, entry.name));
    if (child) total += child.sizeBytes;
  }
  return { sizeBytes: total, isDirectory: true };
}

async function measureDirSize(dirPath: string): Promise<number> {
  const measured = await measureEntrySize(dirPath);
  return measured?.isDirectory ? measured.sizeBytes : 0;
}

function overlapsOtherRoot(
  normEntryPath: string,
  normOwnRoot: string,
  allNormRoots: readonly string[],
): boolean {
  for (const other of allNormRoots) {
    if (other === normOwnRoot) continue;
    if (normEntryPath === other || isSameOrInsidePath(other, normEntryPath)) {
      return true;
    }
  }
  return false;
}

async function isModelDirectory(dir: string) {
  // readdir and rm on a child would follow a linked scan root into another folder.
  return (await lstat(dir).catch(() => null))?.isDirectory() === true;
}

async function scanRootEntries(
  root: StorageScanRoot,
  allNormRoots: readonly string[],
  knownModels: ReadonlyMap<string, KnownModel>,
): Promise<StoredModelEntry[]> {
  if (!(await isModelDirectory(root.dir))) return [];
  let entries;
  try {
    entries = await readdir(root.dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const normOwnRoot = normalizeStoragePath(root.dir);
  const results: StoredModelEntry[] = [];
  for (const entry of entries) {
    if (hasSkipName(root.skipNames, entry.name)) continue;
    const filePath = join(root.dir, entry.name);
    const normEntry = normalizeStoragePath(filePath);
    if (overlapsOtherRoot(normEntry, normOwnRoot, allNormRoots)) continue;
    const measured = await measureEntrySize(filePath);
    if (!measured) continue;
    const model = knownModels.get(normEntry);
    const owner = model?.owner ?? root.owner;
    results.push({
      filePath,
      fileName: entry.name,
      label: model?.label ?? entry.name,
      owner,
      ownerLabel: ownerLabels[owner],
      sizeBytes: measured.sizeBytes,
      known: Boolean(model),
      isDirectory: measured.isDirectory,
    });
  }
  return results;
}

export function isAllowedModelTarget(
  targetPath: string,
  roots: readonly StorageScanRoot[],
  caseInsensitive = CASE_INSENSITIVE_FS,
): boolean {
  const normTarget = normalizeStoragePath(targetPath, caseInsensitive);
  const normParent = normalizeStoragePath(dirname(resolve(targetPath)), caseInsensitive);
  const allNormRoots = roots.map((r) => normalizeStoragePath(r.dir, caseInsensitive));
  const name = basename(resolve(targetPath));
  if (!name) return false;

  for (let i = 0; i < roots.length; i++) {
    const root = roots[i]!;
    const normRoot = allNormRoots[i]!;
    if (normParent !== normRoot) continue;
    if (hasSkipName(root.skipNames, name, caseInsensitive)) return false;
    if (overlapsOtherRoot(normTarget, normRoot, allNormRoots)) return false;
    return true;
  }
  return false;
}

export const getStorageStatus = (): Effect.Effect<StorageStatus> =>
  Effect.gen(function* () {
    const [transcribeStatus, separatorStatus, cleanupStatus] = yield* Effect.all([
      getTranscribeStatus(),
      getVocalSeparatorStatus(),
      getAudioCleanupStatus(),
    ]);

    const { byPath, counts } = modelInventory(transcribeStatus, separatorStatus, cleanupStatus);
    const roots = buildScanRoots();
    const allNormRoots = roots.map((r) => normalizeStoragePath(r.dir));
    const modelGroups = yield* Effect.promise(() =>
      Promise.all(roots.map((root) => scanRootEntries(root, allNormRoots, byPath))),
    );
    const models = modelGroups
      .flat()
      .sort((a, b) => b.sizeBytes - a.sizeBytes || a.label.localeCompare(b.label));

    // Always measure managed runtime dirs on disk even when an env/PATH override is active.
    const [whisperRuntimeSize, bsRoformerRuntimeSize, crispAsrRuntimeSize, alignerRuntimeSize] =
      yield* Effect.promise(() =>
        Promise.all([
          measureDirSize(resolveWhisperRuntimeDir()),
          measureDirSize(resolveBsRoformerRuntimeDir()),
          measureDirSize(resolveCrispAsrRuntimeDir()),
          measureDirSize(resolveAlignerRuntimeDir()),
        ]),
      );

    const runtimes: StorageRuntimeEntry[] = [
      {
        id: "whisper",
        title: "whisper.cpp",
        subtitle: "Transcribe runtime",
        installed: transcribeStatus.binaryReady,
        source: transcribeStatus.binarySource,
        binaryPath: transcribeStatus.binaryPath,
        sizeBytes: whisperRuntimeSize,
        modelCount: counts.whisper,
        removable: transcribeStatus.binarySource === "managed",
      },
      {
        id: "bsroformer",
        title: "BSRoformer.cpp",
        subtitle: "Stem Separator runtime",
        installed: separatorStatus.bsRoformerBinaryReady,
        source: separatorStatus.bsRoformerBinarySource,
        binaryPath: separatorStatus.bsRoformerBinaryPath,
        sizeBytes: bsRoformerRuntimeSize,
        modelCount: counts.bsroformer,
        removable: separatorStatus.bsRoformerBinarySource === "managed",
      },
      {
        id: "crispasr",
        title: "CrispASR",
        subtitle: "Sidon cleanup runtime",
        installed: cleanupStatus.crispAsrBinaryReady,
        source: cleanupStatus.crispAsrBinarySource,
        binaryPath: cleanupStatus.crispAsrBinaryPath,
        sizeBytes: crispAsrRuntimeSize,
        modelCount: counts.crispasr,
        removable: cleanupStatus.crispAsrBinarySource === "managed",
      },
    ];

    if (alignerRuntimeSize > 0) {
      runtimes.push({
        id: "fusealign",
        title: "FuseAlign CLI",
        subtitle: "Precise sync runtime",
        installed: Boolean(transcribeStatus.aligner?.binaryReady),
        source: "managed",
        binaryPath: transcribeStatus.aligner?.binaryPath,
        sizeBytes: alignerRuntimeSize,
        modelCount: counts.fusealign,
        removable: false,
      });
    }

    const totalModelBytes = models.reduce((sum, entry) => sum + entry.sizeBytes, 0);
    const totalRuntimeBytes = runtimes.reduce((sum, entry) => sum + entry.sizeBytes, 0);

    return {
      models,
      runtimes,
      totalModelBytes,
      totalRuntimeBytes,
      totalBytes: totalModelBytes + totalRuntimeBytes,
    };
  });

export const deleteStoredModel = (
  filePath: string,
): Effect.Effect<StorageStatus, ConversionError> =>
  Effect.gen(function* () {
    const roots = buildScanRoots();
    if (
      typeof filePath !== "string" ||
      !filePath.trim() ||
      !isAllowedModelTarget(filePath, roots)
    ) {
      return yield* Effect.fail(
        new ConversionError({ message: "That path cannot be deleted from PostKit Storage." }),
      );
    }

    const target = resolve(filePath);
    yield* Effect.tryPromise({
      try: async () => {
        if (!(await isModelDirectory(dirname(target)))) {
          throw new Error("That folder cannot be managed from PostKit Storage.");
        }
        let info;
        try {
          info = await lstat(target);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
          throw err;
        }
        await rm(target, { recursive: info.isDirectory() && !info.isSymbolicLink(), force: true });
      },
      catch: (cause) =>
        new ConversionError({
          message: cause instanceof Error ? cause.message : "Failed deleting model file.",
          cause,
        }),
    });

    return yield* getStorageStatus();
  });
