import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { Readable } from "node:stream";

import { Effect } from "effect";

import { ConversionError, type ProbeError, type ToolchainError } from "./errors.js";
import { publishOutput } from "./output.js";
import { probeVideo } from "./probe.js";
import { readStreamToString, spawnProcess } from "./process.js";
import { ToolchainService } from "./toolchain.js";
import type {
  BatchConvertOptions,
  BatchConvertResult,
  BatchItemResult,
  ConversionEngine,
  ConvertOptions,
  ConvertProgress,
  ConvertResult,
  HardwareEncoderInfo,
  MediaInfo,
  OutputFormat,
  QualityPreset,
  ToneMapAlgorithm,
  VideoCodec,
} from "./types.js";

interface ContainerProfile {
  readonly ext: OutputFormat;
  readonly audioArgs: string[];
  readonly extraArgs: string[];
}

interface CodecProfile {
  readonly pixFmt: string;
  readonly videoArgs: (quality: QualityPreset, format: OutputFormat) => string[];
}

const H264_CRF_MAP: Record<QualityPreset, string> = {
  lossless: "0",
  high: "16",
  balanced: "20",
  low: "28",
};

const H265_CRF_MAP: Record<QualityPreset, string> = {
  lossless: "0",
  high: "19",
  balanced: "23",
  low: "31",
};

const PRESET_MAP: Record<QualityPreset, string> = {
  lossless: "slow",
  high: "slow",
  balanced: "medium",
  low: "fast",
};

const PRORES_PROFILE_MAP: Record<QualityPreset, string> = {
  lossless: "4", // ProRes 4444
  high: "3", // ProRes 422 HQ
  balanced: "2", // ProRes 422 Standard
  low: "0", // ProRes 422 Proxy
};

const CONTAINER_PROFILES: Record<OutputFormat, ContainerProfile> = {
  mp4: {
    ext: "mp4",
    audioArgs: ["-c:a", "aac", "-b:a", "192k"],
    extraArgs: ["-movflags", "+faststart"],
  },
  mkv: {
    ext: "mkv",
    audioArgs: ["-c:a", "copy"],
    extraArgs: [],
  },
  mov: {
    ext: "mov",
    audioArgs: ["-c:a", "pcm_s16le"],
    extraArgs: [],
  },
};

const CODEC_PROFILES: Record<VideoCodec, CodecProfile> = {
  h264: {
    pixFmt: "yuv420p",
    videoArgs: (q) => [
      "-c:v",
      "libx264",
      "-preset",
      PRESET_MAP[q],
      "-crf",
      H264_CRF_MAP[q],
      "-pix_fmt",
      "yuv420p",
    ],
  },
  h265: {
    pixFmt: "yuv420p",
    videoArgs: (q, format) => [
      "-c:v",
      "libx265",
      "-preset",
      PRESET_MAP[q],
      ...(q === "lossless" ? ["-x265-params", "lossless=1"] : ["-crf", H265_CRF_MAP[q]]),
      "-pix_fmt",
      "yuv420p",
      ...(format === "mp4" || format === "mov" ? ["-tag:v", "hvc1"] : []),
    ],
  },
  prores: {
    pixFmt: "yuv422p10le",
    videoArgs: (q) => [
      "-c:v",
      "prores_ks",
      "-profile:v",
      PRORES_PROFILE_MAP[q],
      "-vendor",
      "apl0",
      "-pix_fmt",
      q === "lossless" ? "yuv444p10le" : "yuv422p10le",
    ],
  },
};

const SDR_DIFFUSE_WHITE_NITS = 203;
const DEFAULT_HDR_PEAK_NITS = 1000;

function buildSetParamsPrefix(media: MediaInfo, engine: ConversionEngine): string | null {
  if (!media.isHdr && engine !== "zscale") return null;

  const fallbackPrimaries = media.isHdr ? "bt2020" : "bt709";
  const fallbackTransfer = media.isHdr ? "smpte2084" : "bt709";
  const fallbackSpace = media.isHdr ? "bt2020nc" : "bt709";

  const parts: string[] = [];
  if (media.colorPrimaries === "unknown") {
    parts.push(`color_primaries=${fallbackPrimaries}`);
  }
  if (media.colorTransfer === "unknown") {
    parts.push(`color_trc=${fallbackTransfer}`);
  }
  if (media.colorSpace === "unknown") {
    parts.push(`colorspace=${fallbackSpace}`);
  }
  return parts.length > 0 ? `setparams=${parts.join(":")}` : null;
}

interface VideoEncoderPlan {
  readonly encoderName: string;
  readonly pixFmt: string;
  readonly inputPrefixArgs: string[];
  readonly filterSuffix?: string;
  readonly videoArgs: string[];
}

const NVENC_PRESET_MAP: Record<QualityPreset, string> = {
  lossless: "p6",
  high: "p6",
  balanced: "p5",
  low: "p3",
};

const VT_QUALITY_MAP: Record<QualityPreset, string> = {
  lossless: "100",
  high: "75",
  balanced: "62",
  low: "38",
};

const AMF_QUALITY_MAP: Record<QualityPreset, string> = {
  lossless: "quality",
  high: "quality",
  balanced: "balanced",
  low: "speed",
};

function buildCpuEncoderPlan(
  codec: VideoCodec,
  quality: QualityPreset,
  format: OutputFormat,
): VideoEncoderPlan {
  const profile = CODEC_PROFILES[codec];
  const encoderName = codec === "prores" ? "prores_ks" : codec === "h265" ? "libx265" : "libx264";
  const pixFmt = codec === "prores" && quality === "lossless" ? "yuv444p10le" : profile.pixFmt;
  return {
    encoderName,
    pixFmt,
    inputPrefixArgs: [],
    videoArgs: profile.videoArgs(quality, format),
  };
}

function buildHardwareEncoderPlan(
  codec: "h264" | "h265",
  quality: QualityPreset,
  format: OutputFormat,
  hw: HardwareEncoderInfo,
): VideoEncoderPlan | null {
  const encoderName = codec === "h265" ? hw.h265 : hw.h264;
  if (!encoderName) return null;

  // Only NVENC supports true lossless hardware encoding across these backends.
  if (quality === "lossless" && hw.backend !== "nvenc") {
    return null;
  }

  const cq = codec === "h265" ? H265_CRF_MAP[quality] : H264_CRF_MAP[quality];
  const hevcTag =
    codec === "h265" && (format === "mp4" || format === "mov") ? ["-tag:v", "hvc1"] : [];

  switch (hw.backend) {
    case "nvenc":
      return {
        encoderName,
        pixFmt: "yuv420p",
        inputPrefixArgs: [],
        videoArgs: [
          "-c:v",
          encoderName,
          "-preset",
          NVENC_PRESET_MAP[quality],
          ...(quality === "lossless"
            ? ["-tune", "lossless"]
            : ["-rc", "vbr", "-cq", cq, "-b:v", "0"]),
          "-pix_fmt",
          "yuv420p",
          ...hevcTag,
        ],
      };

    case "videotoolbox":
      return {
        encoderName,
        pixFmt: "yuv420p",
        inputPrefixArgs: [],
        videoArgs: [
          "-c:v",
          encoderName,
          "-q:v",
          VT_QUALITY_MAP[quality],
          "-pix_fmt",
          "yuv420p",
          ...hevcTag,
        ],
      };

    case "qsv":
      return {
        encoderName,
        pixFmt: "nv12",
        inputPrefixArgs: [],
        videoArgs: [
          "-c:v",
          encoderName,
          "-preset",
          PRESET_MAP[quality],
          "-global_quality",
          cq,
          "-pix_fmt",
          "nv12",
          ...hevcTag,
        ],
      };

    case "vaapi":
      if (!hw.vaapiDevice) return null;
      return {
        encoderName,
        pixFmt: "nv12",
        inputPrefixArgs: ["-vaapi_device", hw.vaapiDevice],
        filterSuffix: "format=nv12,hwupload",
        videoArgs: ["-c:v", encoderName, "-qp", cq, ...hevcTag],
      };

    case "amf":
      return {
        encoderName,
        pixFmt: "yuv420p",
        inputPrefixArgs: [],
        videoArgs: [
          "-c:v",
          encoderName,
          "-quality",
          AMF_QUALITY_MAP[quality],
          "-rc",
          "cqp",
          "-qp_i",
          cq,
          "-qp_p",
          cq,
          "-pix_fmt",
          "yuv420p",
          ...hevcTag,
        ],
      };
  }
}

type NaturalShaderMode = "hlg" | "pq" | "linear";

const NATURAL_TONE_CURVE_GLSL = `float toneCurve(float x) {
  const float k = 0.50;
  x = 0.30 * pow(max(x, 0.0), 0.70);
  return x <= k ? x : k + (1.0 - k) * (1.0 - exp(-(x - k) / (1.0 - k)));
}`;

/**
 * Generates an mpv-compatible `//!HOOK LINEAR` GLSL shader matching WebGL reference
 * HDR-to-SDR tone mapping: 1000-nit BT.2100 HLG OOTF (`hlg`) or SMPTE ST.2084 (`pq`)
 * into 203-nit normalized BT.2020 light, uniform luminance compression via `toneCurve`,
 * and hue-preserving scaling before `libplacebo` converts BT.2020 to BT.709 SDR.
 */
function buildNaturalHookSource(mode: NaturalShaderMode): string {
  const decodeFn =
    mode === "hlg"
      ? `vec3 toNits(vec3 e) {
  const float a = 0.17883277;
  const float b = 0.28466892;
  const float c = 0.55991073;
  vec3 low = e * e / 3.0;
  vec3 high = (exp((e - c) / a) + b) / 12.0;
  vec3 scene = mix(low, high, step(0.5, e));
  float y = dot(scene, vec3(0.2627, 0.6780, 0.0593));
  return 1000.0 * pow(max(y, 1e-6), 0.2) * scene;
}`
      : mode === "pq"
        ? `vec3 toNits(vec3 e) {
  const float m1 = 2610.0 / 16384.0;
  const float m2 = 2523.0 / 4096.0 * 128.0;
  const float c1 = 3424.0 / 4096.0;
  const float c2 = 2413.0 / 4096.0 * 32.0;
  const float c3 = 2392.0 / 4096.0 * 32.0;
  vec3 p = pow(max(e, 0.0), vec3(1.0 / m2));
  return 10000.0 * pow(max(p - c1, 0.0) / (c2 - c3 * p), vec3(1.0 / m1));
}`
        : "";

  const lightExpr =
    mode === "linear"
      ? `vec3 light = max(col.rgb, vec3(0.0));`
      : `vec3 code = clamp(col.rgb, 0.0, 1.0);\n  vec3 light = toNits(code) / ${SDR_DIFFUSE_WHITE_NITS}.0;`;

  return `//!HOOK LINEAR
//!BIND HOOKED
//!DESC PostKit Natural HDR-to-SDR (${mode})
${decodeFn}
${NATURAL_TONE_CURVE_GLSL}
vec4 hook() {
  vec4 col = HOOKED_tex(HOOKED_pos);
  ${lightExpr}
  float y = dot(light, vec3(0.2627, 0.6780, 0.0593));
  light *= y > 0.0 ? toneCurve(y) / y : 0.0;
  return vec4(light, col.a);
}
`;
}

const CPU_REINHARD_NATURAL_PARAM = 0.33;
const CPU_REINHARD_NATURAL_MIN_PEAK = 20;

const cachedNaturalShaderPaths = new Map<NaturalShaderMode, string>();

function ensureNaturalToneMapShaderPath(mode: NaturalShaderMode): string {
  const hookSource = buildNaturalHookSource(mode);
  const cached = cachedNaturalShaderPaths.get(mode);
  if (cached && existsSync(cached)) {
    try {
      if (readFileSync(cached, "utf8") === hookSource) {
        return cached;
      }
    } catch {
      // Rewrite below if unreadable.
    }
  }

  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "default";
  const dir = join(tmpdir(), `postkit-shaders-${uid}`);
  const hash = createHash("sha256").update(hookSource).digest("hex").slice(0, 12);
  const shaderPath = join(dir, `natural-${mode}-${hash}.hook`);

  if (typeof process.getuid === "function") {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.uid !== process.getuid()) {
      throw new Error(`Shader cache directory ${dir} is unsafe or not owned by the current user.`);
    }
  } else {
    mkdirSync(dir, { recursive: true });
  }

  let needsWrite = true;
  if (existsSync(shaderPath)) {
    try {
      needsWrite = readFileSync(shaderPath, "utf8") !== hookSource;
    } catch {
      needsWrite = true;
    }
  }

  if (needsWrite) {
    const tmpPath = join(dir, `.natural-${mode}-${hash}-${randomUUID()}.tmp`);
    try {
      writeFileSync(tmpPath, hookSource, { encoding: "utf8", mode: 0o600 });
      renameSync(tmpPath, shaderPath);
    } catch (error) {
      rmSync(tmpPath, { force: true });
      throw error;
    }
  }

  cachedNaturalShaderPaths.set(mode, shaderPath);
  return shaderPath;
}

/** Escape a file path for two-level FFmpeg filter option parsing (libavfilter -> AVOption). */
export function escapeFfmpegFilterValue(value: string): string {
  return value.replace(/([:=\\' ])/g, "\\$1").replace(/([\\,[\];'])/g, "\\$1");
}

function resolveCpuToneMap(toneMap: ToneMapAlgorithm): "hable" | "mobius" | "reinhard" {
  // FFmpeg's CPU tonemap filter only implements hable, mobius, reinhard, gamma, linear, clip.
  switch (toneMap) {
    case "natural":
    case "reinhard":
      return "reinhard";
    case "mobius":
      return "mobius";
    case "bt.2446a":
    case "spline":
    case "bt.2390":
    case "hable":
      return "hable";
  }
}

function buildFilterGraph(
  engine: ConversionEngine,
  media: MediaInfo,
  toneMap: ToneMapAlgorithm,
  targetPixFmt: string,
  filterSuffix?: string,
): string {
  const isPqOrHlgTransfer =
    media.hdrType === "pq" ||
    media.hdrType === "hlg" ||
    media.colorTransfer === "smpte2084" ||
    media.colorTransfer === "arib-std-b67";
  const isNaturalBypass =
    engine === "libplacebo" &&
    media.isHdr &&
    toneMap === "natural" &&
    media.dolbyVisionProfile !== 5 &&
    isPqOrHlgTransfer;

  const stages: string[] = [];
  if (isNaturalBypass) {
    // Pass raw [0,1] HLG/PQ code values straight into the hook without libplacebo
    // applying its lower-gamma SDR HLG OOTF or DoVi 8.4 highlight trim.
    const primaries =
      media.colorPrimaries && media.colorPrimaries !== "unknown" ? media.colorPrimaries : "bt2020";
    const space =
      media.colorSpace && media.colorSpace !== "unknown" ? media.colorSpace : "bt2020nc";
    stages.push(
      `setparams=color_primaries=${primaries}:color_trc=linear:colorspace=${space}`,
      `sidedata=mode=delete`,
    );
  } else {
    const prefix = buildSetParamsPrefix(media, engine);
    if (prefix) stages.push(prefix);
  }

  if (engine === "libplacebo") {
    if (!media.isHdr) {
      stages.push(
        `libplacebo=tonemapping=clip:gamut_mode=relative:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=${targetPixFmt}`,
      );
    } else if (toneMap === "natural") {
      const mode: NaturalShaderMode = !isNaturalBypass
        ? "linear"
        : media.colorTransfer === "arib-std-b67" || media.hdrType === "hlg"
          ? "hlg"
          : "pq";
      const shaderPath = escapeFfmpegFilterValue(ensureNaturalToneMapShaderPath(mode));
      const doviOpt = isNaturalBypass ? ":apply_dolbyvision=0" : "";
      stages.push(
        `libplacebo=custom_shader_path=${shaderPath}:tonemapping=clip:peak_detect=0:contrast_recovery=0${doviOpt}:gamut_mode=clip:extra_opts=film_strength=0:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=${targetPixFmt}`,
        `setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv`,
      );
    } else {
      stages.push(
        `libplacebo=tonemapping=${toneMap}:gamut_mode=clip:extra_opts=film_strength=0:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=${targetPixFmt}`,
      );
    }
  } else if (!media.isHdr) {
    // Normalize SDR inputs directly without running HDR tone-mapping compression.
    stages.push(`zscale=p=bt709:t=bt709:m=bt709:r=tv`, `format=${targetPixFmt}`);
  } else {
    const cpuToneMap = resolveCpuToneMap(toneMap);
    const peakNits = Math.max(300, media.hdrPeakNits ?? DEFAULT_HDR_PEAK_NITS);
    const peakRatio = Number((peakNits / SDR_DIFFUSE_WHITE_NITS).toFixed(3));
    const tonemapStage =
      toneMap === "natural"
        ? `tonemap=tonemap=reinhard:param=${CPU_REINHARD_NATURAL_PARAM}:desat=0:peak=${Math.max(CPU_REINHARD_NATURAL_MIN_PEAK, peakRatio)}`
        : `tonemap=tonemap=${cpuToneMap}:desat=0:peak=${peakRatio}`;
    stages.push(
      `zscale=t=linear:npl=${SDR_DIFFUSE_WHITE_NITS}`,
      `format=gbrpf32le`,
      `zscale=p=bt709`,
      tonemapStage,
      `zscale=t=bt709:m=bt709:r=tv`,
      `format=${targetPixFmt}`,
    );
  }

  // Strip HDR/Dolby Vision/mastering side data after tone mapping so SDR outputs
  // are never flagged as HDR by players or downstream probes.
  stages.push("sidedata=mode=delete");

  if (filterSuffix) {
    stages.push(filterSuffix);
  }

  return stages.join(",");
}

export function buildConversionArgs(
  options: ConvertOptions,
  media: MediaInfo,
  engine: ConversionEngine,
  encoderPlan: VideoEncoderPlan,
  tempOutputPath: string,
  useHwDecode = true,
): string[] {
  const container = CONTAINER_PROFILES[options.format];
  const vf = buildFilterGraph(
    engine,
    media,
    options.toneMap,
    encoderPlan.pixFmt,
    encoderPlan.filterSuffix,
  );
  const hwDecodeArgs =
    useHwDecode && encoderPlan.inputPrefixArgs.length === 0 ? ["-hwaccel", "auto"] : [];

  const args: string[] = [
    "-y",
    "-hide_banner",
    "-nostdin",
    ...hwDecodeArgs,
    ...encoderPlan.inputPrefixArgs,
    "-i",
    options.inputPath,
    "-map",
    "0:v:0",
    ...(media.hasAudio ? ["-map", "0:a:0?"] : []),
    "-vf",
    vf,
    ...encoderPlan.videoArgs,
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-color_range",
    "tv",
    ...(media.hasAudio ? container.audioArgs : ["-an"]),
    ...container.extraArgs,
    "-progress",
    "pipe:1",
    "-nostats",
    tempOutputPath,
  ];

  return args;
}

function killChildProcess(proc: {
  exitCode: () => number | null;
  kill: (signal?: NodeJS.Signals) => void;
}): void {
  if (proc.exitCode() !== null) return;
  if (process.platform === "win32") proc.kill();
  else proc.kill("SIGKILL");
}

function makeTempOutputPath(outputPath: string): string {
  const dir = dirname(outputPath);
  const ext = extname(outputPath) || ".mp4";
  const base = basename(outputPath, ext);
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return join(dir, `.${base}.postkit-${suffix}.tmp${ext}`);
}

const runFfmpegAttempt = (
  ffmpegPath: string,
  options: ConvertOptions,
  media: MediaInfo,
  engine: ConversionEngine,
  encoderPlan: VideoEncoderPlan,
  useHwDecode: boolean,
  onProgress?: (progress: ConvertProgress) => void,
): Effect.Effect<string, ConversionError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const tempPath = makeTempOutputPath(options.outputPath);
      const args = buildConversionArgs(options, media, engine, encoderPlan, tempPath, useHwDecode);

      yield* Effect.tryPromise({
        try: () => mkdir(dirname(options.outputPath), { recursive: true }),
        catch: (cause) =>
          new ConversionError({
            message: `Cannot create output directory for ${options.outputPath}`,
            cause,
          }),
      });

      const proc = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            spawnProcess(ffmpegPath, args, {
              stdout: "pipe",
              stderr: "pipe",
            }),
          catch: (cause) =>
            new ConversionError({
              message: "Failed to start ffmpeg process",
              cause,
            }),
        }),
        (child) =>
          Effect.promise(async () => {
            if (child.exitCode() === null) {
              killChildProcess(child);
              await child.exited.catch(() => {});
            }
            await rm(tempPath, { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
          }),
      );

      const duration = media.durationSeconds;
      const stderrPromise = readStreamToString(proc.stderr);
      let wasInterrupted = false;

      const progressLoop = async () => {
        const decoder = new TextDecoder();
        let buffer = "";
        let outTimeUs = 0;
        let speed: string | undefined;
        let fps: number | undefined;

        try {
          if (!proc.stdout) return;
          for await (const chunk of proc.stdout as AsyncIterable<Buffer>) {
            buffer += decoder.decode(chunk, { stream: true });

            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? "";

            for (const line of lines) {
              const eq = line.indexOf("=");
              if (eq === -1) continue;
              const key = line.slice(0, eq).trim();
              const val = line.slice(eq + 1).trim();

              if (key === "out_time_us" || key === "out_time_ms") {
                const parsed = Number(val);
                if (Number.isFinite(parsed) && parsed >= 0) {
                  outTimeUs = parsed;
                }
              } else if (key === "speed" && val !== "N/A") {
                speed = val;
              } else if (key === "fps") {
                const parsedFps = Number(val);
                if (Number.isFinite(parsedFps)) fps = parsedFps;
              } else if (key === "progress") {
                const outTimeSeconds = outTimeUs / 1_000_000;
                const percent =
                  val === "end"
                    ? 100
                    : duration > 0
                      ? Math.min(99, Math.max(0, (outTimeSeconds / duration) * 100))
                      : 0;

                onProgress?.({
                  percent: Math.round(percent * 10) / 10,
                  outTimeSeconds,
                  durationSeconds: duration,
                  speed,
                  fps,
                  engine,
                  videoEncoder: encoderPlan.encoderName,
                });
              }
            }
          }
        } catch {
          if (!wasInterrupted) throw new Error("Failed reading ffmpeg progress stream");
        }
      };

      const [, stderrText, rawExitCode] = yield* Effect.tryPromise({
        try: (signal) => {
          const onAbort = () => {
            wasInterrupted = true;
            killChildProcess(proc);
            (proc.stdout as Readable | null)?.destroy();
          };
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }

          return Promise.all([progressLoop(), stderrPromise, proc.exited]).finally(() => {
            signal.removeEventListener("abort", onAbort);
          });
        },
        catch: (cause) =>
          new ConversionError({
            message: "Error while reading ffmpeg output",
            cause,
          }),
      });

      if (wasInterrupted) {
        return yield* Effect.interrupt;
      }

      const exitCode = rawExitCode ?? 1;
      if (exitCode !== 0) {
        const tail = stderrText
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0)
          .slice(-5)
          .join("\n");
        return yield* new ConversionError({
          message: tail || `ffmpeg exited with code ${exitCode}`,
        });
      }

      return yield* Effect.tryPromise({
        try: (signal) => publishOutput(tempPath, options.outputPath, signal),
        catch: (cause) =>
          new ConversionError({
            message: `Cannot save converted file to ${options.outputPath}`,
            cause,
          }),
      });
    }),
  );

const NON_RETRYABLE_CONVERSION_PATTERNS = [
  /no space left on device/i,
  /\benospc\b/i,
  /read-only file system/i,
  /cannot create output directory/i,
  /cannot save converted file/i,
  /invalid data found when processing input/i,
  /moov atom not found/i,
  /corrupt/i,
  /disk quota exceeded/i,
  /error opening (?:input|output)\b[^\n]*(?:no such file or directory|permission denied|\beacces\b|\beperm\b)/i,
];

export function isNonRetryableConversionError(message: string): boolean {
  return NON_RETRYABLE_CONVERSION_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Converts an HDR (or untagged) video file to color-accurate SDR using `libplacebo`
 * when Vulkan is available (falling back to CPU `zscale` + `tonemap`) and GPU
 * hardware encoding (`nvenc`, `videotoolbox`, `qsv`, `vaapi`, `amf`) when available.
 */
export const convertHdrToSdr = (
  options: ConvertOptions,
  onProgress?: (progress: ConvertProgress) => void,
): Effect.Effect<ConvertResult, ConversionError | ProbeError | ToolchainError, ToolchainService> =>
  Effect.gen(function* () {
    const resolvedInput = resolve(options.inputPath);
    const resolvedOutput = resolve(options.outputPath);
    const isSamePath =
      process.platform === "win32"
        ? resolvedInput.toLowerCase() === resolvedOutput.toLowerCase()
        : resolvedInput === resolvedOutput;
    if (isSamePath) {
      return yield* new ConversionError({
        message: "Output path cannot be the same as the input file.",
      });
    }

    if (options.codec === "prores" && options.format !== "mov") {
      return yield* new ConversionError({
        message: "ProRes codec requires MOV container format.",
      });
    }

    const encoderPreference = options.encoderPreference ?? "auto";
    if (encoderPreference !== "auto" && encoderPreference !== "cpu" && options.codec === "prores") {
      return yield* new ConversionError({
        message:
          "GPU hardware encoding is only available for H.264 and H.265. Choose Auto or CPU for ProRes.",
      });
    }

    const startedAt = Date.now();
    const toolchain = yield* ToolchainService;
    const { ffmpegPath } = yield* toolchain.ensure();
    const media = yield* probeVideo(options.inputPath);

    const canPlacebo =
      options.preferLibplacebo !== false && (yield* toolchain.supportsLibplacebo(ffmpegPath));

    const hwEncoders =
      encoderPreference !== "cpu" && options.codec !== "prores"
        ? yield* toolchain.detectHardwareEncoders(ffmpegPath)
        : [];

    const selectedHwEncoders =
      encoderPreference === "auto" || encoderPreference === "gpu"
        ? hwEncoders
        : hwEncoders.filter((hw) => hw.backend === encoderPreference);

    const hwPlans =
      options.codec !== "prores"
        ? selectedHwEncoders
            .map((hw) =>
              buildHardwareEncoderPlan(
                options.codec as "h264" | "h265",
                options.quality,
                options.format,
                hw,
              ),
            )
            .filter((p): p is VideoEncoderPlan => p !== null)
        : [];

    if (encoderPreference !== "auto" && encoderPreference !== "cpu" && hwPlans.length === 0) {
      return yield* new ConversionError({
        message: `No working GPU hardware encoder found for ${options.codec.toUpperCase()} (${encoderPreference}).`,
      });
    }

    const cpuPlan = buildCpuEncoderPlan(options.codec, options.quality, options.format);

    const attempts: Array<{
      readonly engine: ConversionEngine;
      readonly plan: VideoEncoderPlan;
      readonly useHwDecode: boolean;
    }> = [];

    const engines: ConversionEngine[] = canPlacebo ? ["libplacebo", "zscale"] : ["zscale"];

    for (const hwPlan of hwPlans) {
      for (const engine of engines) {
        attempts.push({ engine, plan: hwPlan, useHwDecode: true });
      }
      if (hwPlan.inputPrefixArgs.length === 0) {
        for (const engine of engines) {
          attempts.push({ engine, plan: hwPlan, useHwDecode: false });
        }
      }
    }

    if (encoderPreference === "auto" || encoderPreference === "cpu") {
      for (const engine of engines) {
        attempts.push({ engine, plan: cpuPlan, useHwDecode: true });
      }
      for (const engine of engines) {
        attempts.push({ engine, plan: cpuPlan, useHwDecode: false });
      }
    }

    for (const [index, attemptSpec] of attempts.entries()) {
      const res = yield* runFfmpegAttempt(
        ffmpegPath,
        options,
        media,
        attemptSpec.engine,
        attemptSpec.plan,
        attemptSpec.useHwDecode,
        onProgress,
      ).pipe(Effect.result);

      if (res._tag === "Success") {
        return {
          outputPath: res.success,
          engineUsed: attemptSpec.engine,
          videoEncoder: attemptSpec.plan.encoderName,
          durationMs: Date.now() - startedAt,
        };
      }
      if (index === attempts.length - 1 || isNonRetryableConversionError(res.failure.message)) {
        return yield* res.failure;
      }
    }
    return yield* new ConversionError({ message: "No compatible encoder is available." });
  });

export interface BatchConvertCallbacks {
  readonly onItemStart?: (itemId: string) => void;
  readonly onItemProgress?: (itemId: string, progress: ConvertProgress) => void;
  readonly onItemComplete?: (itemId: string, result: ConvertResult) => void;
  readonly onItemError?: (itemId: string, message: string) => void;
}

/**
 * Converts a batch of HDR videos to SDR concurrently across bounded Effect fibers.
 * Per-item failures are isolated so sibling fibers continue; interrupting the batch
 * fiber immediately cancels all active `ffmpeg` child processes and cleans temp files.
 */
export const convertBatchHdrToSdr = (
  options: BatchConvertOptions,
  callbacks?: BatchConvertCallbacks,
): Effect.Effect<BatchConvertResult, ToolchainError, ToolchainService> =>
  Effect.gen(function* () {
    const startedAt = Date.now();
    if (options.items.length === 0) {
      return {
        results: [],
        completedCount: 0,
        failedCount: 0,
        durationMs: 0,
      };
    }

    const toolchain = yield* ToolchainService;
    const { ffmpegPath } = yield* toolchain.ensure();
    if (options.items.some((item) => item.preferLibplacebo !== false)) {
      yield* toolchain.supportsLibplacebo(ffmpegPath);
    }
    if (
      options.items.some(
        (item) => (item.encoderPreference ?? "auto") !== "cpu" && item.codec !== "prores",
      )
    ) {
      yield* toolchain.detectHardwareEncoders(ffmpegPath);
    }

    const rawConcurrency = options.concurrency;
    const concurrency =
      typeof rawConcurrency === "number" && Number.isFinite(rawConcurrency)
        ? Math.max(1, Math.min(8, Math.floor(rawConcurrency)))
        : 2;

    const results = yield* Effect.forEach(
      options.items,
      (item): Effect.Effect<BatchItemResult, never, ToolchainService> =>
        Effect.gen(function* () {
          callbacks?.onItemStart?.(item.id);

          const outcome = yield* convertHdrToSdr(item, (progress) =>
            callbacks?.onItemProgress?.(item.id, progress),
          ).pipe(Effect.result);

          if (outcome._tag === "Success") {
            callbacks?.onItemComplete?.(item.id, outcome.success);
            return {
              id: item.id,
              status: "completed" as const,
              result: outcome.success,
            };
          }

          const message = outcome.failure.message;
          callbacks?.onItemError?.(item.id, message);
          return {
            id: item.id,
            status: "failed" as const,
            message,
          };
        }),
      { concurrency },
    );

    const completedCount = results.filter((r) => r.status === "completed").length;
    return {
      results,
      completedCount,
      failedCount: results.length - completedCount,
      durationMs: Date.now() - startedAt,
    };
  });
