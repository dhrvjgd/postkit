import { readFile, writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { join } from "node:path";

import { readStreamToString, spawnProcess } from "./process.js";
import type { TranscriptWord } from "./types.js";

export const FUSEALIGN_ID = "fusealign-v2-q8_0" as const;
export const FUSEALIGN_LABEL = "FuseAlign v2";
export const FUSEALIGN_FILE_NAME = "fusealign-multilingual-v2-q8_0.gguf";
export const FUSEALIGN_SIZE_BYTES = 514803776;
export const FUSEALIGN_URL =
  "https://huggingface.co/Zyphra/zyphra-fusealign-v2/resolve/main/fusealign-multilingual-v2-q8_0.gguf";
export const FUSEALIGN_REPO_URL = "https://github.com/Zyphra/fusealign-multilingual.git";

const FUSEALIGN_SINGLE_MAX_SECONDS = 28;
const FUSEALIGN_SINGLE_MAX_BYTES = 950;
const FUSEALIGN_TARGET_CORE_SECONDS = 24;
const FUSEALIGN_CONTEXT_PAD_SECONDS = 2;

interface FuseAlignWordJson {
  word?: unknown;
  start?: unknown;
  end?: unknown;
  presence?: unknown;
  placed?: unknown;
}

interface FuseAlignBatchRowJson {
  clip_id?: unknown;
  words?: unknown;
  error?: unknown;
}

export interface FuseAlignChunkPlan {
  readonly id: string;
  readonly coreStartIdx: number;
  readonly coreEndIdx: number;
  readonly coreStartSec: number;
  readonly coreEndSec: number;
  readonly wordStartIdx: number;
  readonly wordEndIdx: number;
  readonly windowStartSec: number;
  readonly windowEndSec: number;
}

export function resolveDefaultFuseAlignThreads(cpuCount = cpus().length): number {
  return Math.max(1, Math.min(8, cpuCount > 1 ? cpuCount - 1 : 1));
}

function parseFuseAlignWordArray(raw: unknown, validIndexes?: Set<number>): TranscriptWord[] {
  if (!Array.isArray(raw)) {
    throw new Error("Unexpected FuseAlign output (expected JSON array)");
  }

  const out: TranscriptWord[] = [];
  for (const item of raw as FuseAlignWordJson[]) {
    if (!item || typeof item !== "object") continue;
    const word = typeof item.word === "string" ? item.word : "";
    if (!word) continue;
    const startSec = typeof item.start === "number" && Number.isFinite(item.start) ? item.start : 0;
    const endSec = typeof item.end === "number" && Number.isFinite(item.end) ? item.end : startSec;
    const startMs = Math.max(0, Math.round(startSec * 1000));
    const endMs = Math.max(startMs + 1, Math.round(endSec * 1000));
    if (
      typeof item.start === "number" &&
      Number.isFinite(item.start) &&
      item.start >= 0 &&
      typeof item.end === "number" &&
      Number.isFinite(item.end) &&
      item.end > item.start &&
      item.placed !== false
    )
      validIndexes?.add(out.length);
    out.push({ word, startMs, endMs });
  }

  return out;
}

/**
 * Parses `fusealign-cli` single-mode JSON stdout into integer-millisecond `TranscriptWord[]`.
 */
export function parseFuseAlignOutput(rawJson: string): TranscriptWord[] {
  return parseFuseAlignWordArray(JSON.parse(rawJson));
}

/**
 * Builds CLI arguments for `fusealign-cli`.
 * Uses `--tokens` to keep exact Whisper word boundaries (including Devanagari/CJK/Hinglish).
 */
export function buildFuseAlignArgs(params: {
  modelPath: string;
  wavPath: string;
  words: readonly string[];
  anchorsPath?: string;
  threads?: number;
}): string[] {
  const args: string[] = [
    "-m",
    params.modelPath,
    "-a",
    params.wavPath,
    "--tokens",
    JSON.stringify(params.words),
    "-d",
    "auto",
    "-t",
    String(params.threads ?? resolveDefaultFuseAlignThreads()),
  ];

  if (params.anchorsPath) {
    args.push("--anchors", params.anchorsPath);
  }

  return args;
}

export function buildFuseAlignBatchArgs(params: {
  modelPath: string;
  inputJsonlPath: string;
  outputJsonlPath: string;
  threads?: number;
}): string[] {
  return [
    "-m",
    params.modelPath,
    "--batch",
    params.inputJsonlPath,
    "-o",
    params.outputJsonlPath,
    "-d",
    "auto",
    "-t",
    String(params.threads ?? resolveDefaultFuseAlignThreads()),
  ];
}

export function parseWavPcm16Mono(buffer: Buffer): {
  samples: Int16Array;
  sampleRate: number;
} {
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Invalid WAV header");
  }
  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 16000;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (chunkId === "fmt ") {
      if (chunkSize < 16 || body + 16 > buffer.length) {
        throw new Error("Truncated WAV fmt chunk");
      }
      audioFormat = buffer.readUInt16LE(body);
      channels = buffer.readUInt16LE(body + 2);
      sampleRate = buffer.readUInt32LE(body + 4);
      bitsPerSample = buffer.readUInt16LE(body + 14);
    } else if (chunkId === "data") {
      dataStart = body;
      dataSize = Math.min(chunkSize, buffer.length - body);
      break;
    }
    offset = body + chunkSize + (chunkSize % 2);
  }

  if (dataStart < 0 || audioFormat !== 1 || bitsPerSample !== 16 || channels < 1) {
    throw new Error(
      `Expected mono 16-bit PCM WAV for FuseAlign (format=${audioFormat}, bits=${bitsPerSample}, channels=${channels})`,
    );
  }

  const frames = Math.floor(dataSize / (channels * 2));
  const samples = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    samples[i] = buffer.readInt16LE(dataStart + i * channels * 2);
  }
  return { samples, sampleRate };
}

export function encodeWavPcm16Mono(samples: Int16Array, sampleRate = 16000): Buffer {
  const dataBytes = samples.length * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i]!, 44 + i * 2);
  }
  return buf;
}

/**
 * Finds the quietest 40 ms RMS energy valley inside `[minSec, maxSec]`,
 * used to snap chunk boundaries into silence without needing a separate VAD model.
 */
export function findQuietestSplitSec(
  samples: Int16Array,
  sampleRate: number,
  minSec: number,
  maxSec: number,
  fallbackSec: number,
): number {
  const totalSec = samples.length / sampleRate;
  const lo = Math.max(0, Math.min(totalSec, minSec));
  const hi = Math.max(lo, Math.min(totalSec, maxSec));
  const winLen = Math.max(1, Math.floor(sampleRate * 0.04));
  const hop = Math.max(1, Math.floor(sampleRate * 0.02));
  const startIdx = Math.floor(lo * sampleRate);
  const endIdx = Math.min(samples.length, Math.floor(hi * sampleRate));

  if (endIdx - startIdx < winLen) {
    return Math.max(lo, Math.min(hi, fallbackSec));
  }

  let bestEnergy = Number.POSITIVE_INFINITY;
  let bestCenter = Math.max(lo, Math.min(hi, fallbackSec));
  for (let pos = startIdx; pos + winLen <= endIdx; pos += hop) {
    let sumSq = 0;
    for (let i = 0; i < winLen; i++) {
      const s = samples[pos + i]! / 32768;
      sumSq += s * s;
    }
    const energy = sumSq / winLen;
    if (energy < bestEnergy) {
      bestEnergy = energy;
      bestCenter = (pos + winLen / 2) / sampleRate;
    }
  }
  return bestCenter;
}

function measureWordsUtf8Bytes(
  words: readonly TranscriptWord[],
  start: number,
  end: number,
): number {
  if (end <= start) return 0;
  let bytes = end - start - 1; // spaces
  for (let i = start; i < end; i++) {
    bytes += Buffer.byteLength(words[i]!.word, "utf8");
  }
  return bytes;
}

function computeRmsEnergy(
  samples: Int16Array,
  sampleRate: number,
  startSec: number,
  endSec: number,
): number {
  const s0 = Math.max(0, Math.floor(startSec * sampleRate));
  const s1 = Math.min(samples.length, Math.ceil(endSec * sampleRate));
  if (s1 <= s0) return 0;
  let sumSq = 0;
  const step = Math.max(1, Math.floor((s1 - s0) / 800));
  let count = 0;
  for (let i = s0; i < s1; i += step) {
    const v = samples[i]! / 32768;
    sumSq += v * v;
    count++;
  }
  return count > 0 ? Math.sqrt(sumSq / count) : 0;
}

/**
 * Plans ≤28 s, ≤950-byte overlapping chunks directly from Whisper word timestamps
 * and snaps boundaries to quiet RMS energy valleys.
 * Works identically for every script (English, Hinglish, Devanagari, CJK, Arabic, Russian),
 * bypassing FuseAlign's ASCII-only internal `long_form()` anchor matcher.
 */
export function planFuseAlignChunks(
  words: readonly TranscriptWord[],
  samples: Int16Array,
  sampleRate: number,
  options: {
    targetCoreSec?: number;
    maxChunkSec?: number;
    contextPadSec?: number;
    maxTextBytes?: number;
  } = {},
): FuseAlignChunkPlan[] {
  if (words.length === 0) return [];
  const totalSec = samples.length / sampleRate;
  const targetCoreSec = options.targetCoreSec ?? FUSEALIGN_TARGET_CORE_SECONDS;
  const maxChunkSec = options.maxChunkSec ?? FUSEALIGN_SINGLE_MAX_SECONDS;
  const contextPadSec = options.contextPadSec ?? FUSEALIGN_CONTEXT_PAD_SECONDS;
  const maxTextBytes = options.maxTextBytes ?? FUSEALIGN_SINGLE_MAX_BYTES;
  const coreByteBudget = Math.max(200, maxTextBytes - 160);

  const plans: FuseAlignChunkPlan[] = [];
  let coreStart = 0;

  while (coreStart < words.length) {
    const startSec = Math.max(0, words[coreStart]!.startMs / 1000);
    let maxEnd = coreStart + 1;
    while (maxEnd < words.length) {
      const span = Math.max(0, words[maxEnd]!.endMs / 1000 - startSec);
      const bytes = measureWordsUtf8Bytes(words, coreStart, maxEnd + 1);
      if (span > targetCoreSec || bytes > coreByteBudget) break;
      maxEnd++;
    }

    let coreEnd = maxEnd;
    if (maxEnd < words.length && maxEnd - coreStart >= 4) {
      // Pick the cleanest sentence/pause/energy-valley cut in the last 35% of the window.
      const searchStart = Math.max(
        coreStart + 1,
        coreStart + Math.floor((maxEnd - coreStart) * 0.65),
      );
      let bestIdx = maxEnd;
      let bestScore = Number.NEGATIVE_INFINITY;
      for (let i = searchStart; i <= maxEnd; i++) {
        const prev = words[i - 1]!;
        const next = words[i]!;
        const gapSec = Math.max(0, (next.startMs - prev.endMs) / 1000);
        const punctBonus = /[.?!।۔！？]$/.test(prev.word)
          ? 1.5
          : /[,;:،]$/.test(prev.word)
            ? 0.5
            : 0;
        const valleyRms =
          gapSec > 0.02
            ? computeRmsEnergy(samples, sampleRate, prev.endMs / 1000, next.startMs / 1000)
            : 0.2;
        const score = punctBonus + Math.min(gapSec, 2.0) * 1.2 - valleyRms * 2.0;
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      coreEnd = bestIdx;
    }

    const coreStartSec = coreStart === 0 ? 0 : Math.max(0, words[coreStart]!.startMs / 1000);
    const coreEndSec =
      coreEnd >= words.length
        ? totalSec
        : Math.min(totalSec, Math.max(coreStartSec + 0.05, words[coreEnd - 1]!.endMs / 1000));

    // Snap chunk audio window to quietest local energy valley inside context pad.
    const prevWordEndSec = coreStart > 0 ? Math.max(0, words[coreStart - 1]!.endMs / 1000) : 0;
    const rawWinStart = Math.max(0, coreStartSec - contextPadSec);
    let winStartSec =
      coreStart === 0
        ? 0
        : findQuietestSplitSec(
            samples,
            sampleRate,
            rawWinStart,
            Math.max(rawWinStart, Math.min(coreStartSec, prevWordEndSec)),
            rawWinStart,
          );

    const nextWordStartSec =
      coreEnd < words.length ? Math.min(totalSec, words[coreEnd]!.startMs / 1000) : totalSec;
    const rawWinEnd = Math.min(totalSec, coreEndSec + contextPadSec);
    let winEndSec =
      coreEnd >= words.length
        ? totalSec
        : findQuietestSplitSec(
            samples,
            sampleRate,
            Math.min(rawWinEnd, Math.max(coreEndSec, nextWordStartSec)),
            rawWinEnd,
            rawWinEnd,
          );

    // Clamp window to strictly stay within FuseAlign's 28 s single-chunk ceiling.
    if (winEndSec - winStartSec > maxChunkSec) {
      const excess = winEndSec - winStartSec - maxChunkSec;
      const trimLeft = Math.min(excess / 2, Math.max(0, coreStartSec - winStartSec));
      winStartSec += trimLeft;
      winEndSec -= excess - trimLeft;
      if (winEndSec - winStartSec > maxChunkSec) {
        winEndSec = Math.min(totalSec, winStartSec + maxChunkSec);
      }
    }

    // Expand context words whose timestamps sit inside the window (while staying <= maxTextBytes).
    let wordStartIdx = coreStart;
    while (wordStartIdx > 0) {
      const w = words[wordStartIdx - 1]!;
      const midSec = (w.startMs + w.endMs) / 2000;
      if (midSec < winStartSec) break;
      if (measureWordsUtf8Bytes(words, wordStartIdx - 1, coreEnd) > maxTextBytes) break;
      wordStartIdx--;
    }

    let wordEndIdx = coreEnd;
    while (wordEndIdx < words.length) {
      const w = words[wordEndIdx]!;
      const midSec = (w.startMs + w.endMs) / 2000;
      if (midSec > winEndSec) break;
      if (measureWordsUtf8Bytes(words, wordStartIdx, wordEndIdx + 1) > maxTextBytes) break;
      wordEndIdx++;
    }

    plans.push({
      id: `chunk-${plans.length}`,
      coreStartIdx: coreStart,
      coreEndIdx: coreEnd,
      coreStartSec,
      coreEndSec,
      wordStartIdx,
      wordEndIdx,
      windowStartSec: winStartSec,
      windowEndSec: Math.max(winStartSec + 0.05, winEndSec),
    });

    coreStart = coreEnd;
  }

  return plans;
}

/**
 * Stitches shifted per-chunk predictions back into the full word list.
 * Predictions inside a chunk's core always beat context-only predictions.
 */
export function stitchFuseAlignChunkResults(
  originalWords: readonly TranscriptWord[],
  plans: readonly FuseAlignChunkPlan[],
  chunkResults: ReadonlyMap<string, readonly TranscriptWord[]>,
  alignedWordIndexes?: Set<number>,
  validChunkIndexes?: ReadonlyMap<string, ReadonlySet<number>>,
): TranscriptWord[] {
  const best: Array<{ word: TranscriptWord; rank: number; score: number; valid: boolean } | null> =
    new Array(originalWords.length).fill(null);

  for (const plan of plans) {
    const aligned = chunkResults.get(plan.id);
    const expectedLen = plan.wordEndIdx - plan.wordStartIdx;
    if (!aligned || aligned.length !== expectedLen) continue;
    const offsetMs = Math.round(plan.windowStartSec * 1000);

    for (let j = 0; j < expectedLen; j++) {
      const globalIdx = plan.wordStartIdx + j;
      const w = aligned[j]!;
      const shiftedStart = Math.max(0, w.startMs + offsetMs);
      const shiftedEnd = Math.max(shiftedStart + 1, w.endMs + offsetMs);
      const inCore = globalIdx >= plan.coreStartIdx && globalIdx < plan.coreEndIdx;
      const centerSec = (shiftedStart + shiftedEnd) / 2000;
      const rank = inCore ? 1 : 0;
      const score = inCore
        ? Math.min(centerSec - plan.coreStartSec, plan.coreEndSec - centerSec)
        : -Math.max(plan.coreStartSec - centerSec, centerSec - plan.coreEndSec);

      const prev = best[globalIdx];
      if (!prev || rank > prev.rank || (rank === prev.rank && score > prev.score)) {
        best[globalIdx] = {
          word: { word: originalWords[globalIdx]!.word, startMs: shiftedStart, endMs: shiftedEnd },
          rank,
          score,
          valid:
            (!validChunkIndexes || validChunkIndexes.get(plan.id)?.has(j) === true) &&
            w.word === originalWords[globalIdx]!.word &&
            Number.isFinite(w.startMs) &&
            Number.isFinite(w.endMs) &&
            w.endMs > w.startMs,
        };
      }
    }
  }

  best.forEach((entry, index) => {
    if (entry?.valid) alignedWordIndexes?.add(index);
  });
  return originalWords.map((orig, idx) => best[idx]?.word ?? orig);
}

/**
 * Runs the native `fusealign-cli` binary against a 16 kHz mono WAV and Whisper word list.
 * For long-form clips (>28 s or >950 UTF-8 bytes), pre-chunks using Whisper timestamps
 * snapped to quiet RMS energy valleys and aligns all chunks in a single `--batch` call.
 */
export async function alignWordsWithFuseAlign(params: {
  binaryPath: string;
  modelPath: string;
  wavPath: string;
  tempDir: string;
  words: readonly TranscriptWord[];
  /** Reports which words have actual, structurally matched alignment results. */
  alignedWordIndexes?: Set<number>;
  durationSeconds?: number;
  threads?: number;
  signal?: AbortSignal;
}): Promise<TranscriptWord[]> {
  params.signal?.throwIfAborted();
  if (params.words.length === 0) return [];

  const tokens = params.words.map((w) => w.word);
  const utf8Bytes = Buffer.byteLength(tokens.join(" "), "utf8");
  let parsedWav: { samples: Int16Array; sampleRate: number } | null = null;
  let durationSeconds =
    typeof params.durationSeconds === "number" &&
    Number.isFinite(params.durationSeconds) &&
    params.durationSeconds > 0
      ? params.durationSeconds
      : 0;
  if (durationSeconds <= 0) {
    parsedWav = parseWavPcm16Mono(await readFile(params.wavPath, { signal: params.signal }));
    durationSeconds = parsedWav.samples.length / parsedWav.sampleRate;
  }
  const isLongForm =
    durationSeconds > FUSEALIGN_SINGLE_MAX_SECONDS || utf8Bytes > FUSEALIGN_SINGLE_MAX_BYTES;

  if (!isLongForm) {
    const args = buildFuseAlignArgs({
      modelPath: params.modelPath,
      wavPath: params.wavPath,
      words: tokens,
      threads: params.threads,
    });

    const proc = spawnProcess(params.binaryPath, args, {
      stdout: "pipe",
      stderr: "pipe",
      signal: params.signal,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      readStreamToString(proc.stdout),
      readStreamToString(proc.stderr),
      proc.exited,
    ]);
    params.signal?.throwIfAborted();

    if (exitCode !== 0) {
      throw new Error(
        stderr.trim().split(/\r?\n/).slice(-4).join("\n") ||
          `fusealign-cli exited with code ${exitCode}`,
      );
    }

    const validIndexes = new Set<number>();
    const aligned = parseFuseAlignWordArray(JSON.parse(stdout), validIndexes);
    if (aligned.length !== params.words.length) return [...params.words];
    aligned.forEach((word, index) => {
      if (
        validIndexes.has(index) &&
        word.word === params.words[index]?.word &&
        Number.isFinite(word.startMs) &&
        Number.isFinite(word.endMs) &&
        word.endMs > word.startMs
      )
        params.alignedWordIndexes?.add(index);
    });
    return aligned;
  }

  // Long-form path: pre-chunk in JS and run a single `fusealign-cli --batch` invocation.
  const { samples, sampleRate } =
    parsedWav ?? parseWavPcm16Mono(await readFile(params.wavPath, { signal: params.signal }));
  const plans = planFuseAlignChunks(params.words, samples, sampleRate);
  if (plans.length === 0) return [...params.words];

  const batchRows: string[] = [];
  for (const plan of plans) {
    params.signal?.throwIfAborted();
    const s0 = Math.max(0, Math.floor(plan.windowStartSec * sampleRate));
    const s1 = Math.min(samples.length, Math.ceil(plan.windowEndSec * sampleRate));
    const chunkWavPath = join(params.tempDir, `fusealign-${plan.id}.wav`);
    await writeFile(chunkWavPath, encodeWavPcm16Mono(samples.subarray(s0, s1), sampleRate), {
      signal: params.signal,
    });
    batchRows.push(
      JSON.stringify({
        clip_id: plan.id,
        audio: chunkWavPath,
        tokens: tokens.slice(plan.wordStartIdx, plan.wordEndIdx),
      }),
    );
  }

  const inputJsonlPath = join(params.tempDir, "fusealign-batch-in.jsonl");
  const outputJsonlPath = join(params.tempDir, "fusealign-batch-out.jsonl");
  await writeFile(inputJsonlPath, `${batchRows.join("\n")}\n`, "utf8");

  const args = buildFuseAlignBatchArgs({
    modelPath: params.modelPath,
    inputJsonlPath,
    outputJsonlPath,
    threads: params.threads,
  });

  const proc = spawnProcess(params.binaryPath, args, {
    stdout: "ignore",
    stderr: "pipe",
    signal: params.signal,
  });
  const [stderr, exitCode] = await Promise.all([readStreamToString(proc.stderr), proc.exited]);
  params.signal?.throwIfAborted();

  if (exitCode !== 0) {
    throw new Error(
      stderr.trim().split(/\r?\n/).slice(-4).join("\n") ||
        `fusealign-cli --batch exited with code ${exitCode}`,
    );
  }

  const rawOut = await readFile(outputJsonlPath, "utf8").catch(() => "");
  if (!rawOut.trim()) {
    throw new Error(
      stderr.trim().split(/\r?\n/).slice(-4).join("\n") ||
        `fusealign-cli --batch produced no output (exit ${exitCode})`,
    );
  }

  const chunkResults = new Map<string, TranscriptWord[]>();
  const validChunkIndexes = new Map<string, Set<number>>();
  for (const [lineIdx, line] of rawOut.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row: FuseAlignBatchRowJson;
    try {
      row = JSON.parse(trimmed) as FuseAlignBatchRowJson;
    } catch (cause) {
      throw new Error(
        `Malformed FuseAlign batch JSONL at line ${lineIdx + 1}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        { cause },
      );
    }
    if (typeof row.clip_id !== "string" || row.error || !row.words) continue;
    const valid = new Set<number>();
    chunkResults.set(row.clip_id, parseFuseAlignWordArray(row.words, valid));
    validChunkIndexes.set(row.clip_id, valid);
  }

  if (chunkResults.size === 0) {
    throw new Error(
      stderr.trim().split(/\r?\n/).slice(-4).join("\n") ||
        `fusealign-cli --batch failed for all chunks (exit ${exitCode})`,
    );
  }

  return stitchFuseAlignChunkResults(
    params.words,
    plans,
    chunkResults,
    params.alignedWordIndexes,
    validChunkIndexes,
  );
}

/**
 * Groups word-level timestamps into short Premiere/CapCut-style caption cues.
 */
export function groupWordsIntoShortSegments(
  words: readonly TranscriptWord[],
  maxChars = 24,
  maxPauseMs = 600,
): Array<{ startMs: number; endMs: number; text: string }> {
  const segments: Array<{ startMs: number; endMs: number; text: string }> = [];
  let bucket: TranscriptWord[] = [];
  let charCount = 0;

  const flush = () => {
    if (bucket.length === 0) return;
    segments.push({
      startMs: bucket[0]!.startMs,
      endMs: bucket[bucket.length - 1]!.endMs,
      text: bucket.map((w) => w.word).join(" "),
    });
    bucket = [];
    charCount = 0;
  };

  for (const w of words) {
    const prev = bucket[bucket.length - 1];
    const addedLen = (bucket.length > 0 ? 1 : 0) + w.word.length;
    const pause = prev ? w.startMs - prev.endMs : 0;

    if (bucket.length > 0 && (charCount + addedLen > maxChars || pause > maxPauseMs)) {
      flush();
    }

    bucket.push(w);
    charCount += addedLen;

    if (/[.?!।۔！？]$/.test(w.word)) {
      flush();
    }
  }
  flush();

  return segments;
}

/**
 * Snaps each cue's `endMs` to the next cue's `startMs` so consecutive captions
 * or words sit back-to-back with no gaps (and no overlaps) on an editor timeline.
 */
export function makeTimingsGapless<T extends { startMs: number; endMs: number }>(
  items: readonly T[],
): T[] {
  if (items.length <= 1) return [...items];
  return items.map((item, idx) => {
    const next = items[idx + 1];
    if (!next) return item;
    const nextStart = Math.max(item.startMs, next.startMs);
    return nextStart === item.endMs ? item : { ...item, endMs: nextStart };
  });
}
