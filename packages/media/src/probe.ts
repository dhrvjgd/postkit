import { stat } from "node:fs/promises";
import { basename, extname } from "node:path";

import { Effect } from "effect";

import { ProbeError, type ToolchainError } from "./errors.js";
import { readStreamToString, spawnProcess } from "./process.js";
import { ToolchainService } from "./toolchain.js";
import type { HdrType, MediaInfo, ProbeFileResult, ToolchainPaths } from "./types.js";

interface FfprobeSideData {
  side_data_type?: string;
  max_luminance?: string;
  min_luminance?: string;
  max_content?: number;
  max_average?: number;
  dv_profile?: number;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  profile?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  bits_per_raw_sample?: string;
  bit_rate?: string;
  color_space?: string;
  color_transfer?: string;
  color_primaries?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
  nb_frames?: string;
  sample_rate?: string;
  channels?: number;
  tags?: Record<string, string>;
  disposition?: {
    attached_pic?: number;
  };
  side_data_list?: FfprobeSideData[];
}

interface FfprobeOutput {
  format?: {
    format_name?: string;
    format_long_name?: string;
    duration?: string;
    size?: string;
    bit_rate?: string;
    tags?: Record<string, string>;
  };
  streams?: FfprobeStream[];
}

const IMAGE_CODECS = new Set([
  "png",
  "apng",
  "mjpeg",
  "ljpeg",
  "webp",
  "bmp",
  "tiff",
  "gif",
  "svg",
  "ppm",
  "pgm",
  "pbm",
  "pam",
  "pcx",
  "targa",
  "sgi",
  "exr",
  "dpx",
  "qoi",
  "jxl",
  "jpeg2000",
]);

const STILL_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".tif",
  ".tiff",
  ".svg",
  ".heic",
  ".heif",
  ".avif",
  ".jxl",
  ".ico",
]);

const AUDIO_EXTENSIONS = new Set([
  ".mp3",
  ".flac",
  ".m4a",
  ".aac",
  ".wav",
  ".ogg",
  ".opus",
  ".aif",
  ".aiff",
  ".wma",
]);

const AUDIO_FORMAT_TOKENS = new Set(["mp3", "flac", "ogg", "wav", "aac", "aiff"]);

const SDR_TRANSFERS = new Set([
  "bt709",
  "gamma22",
  "gamma28",
  "smpte170m",
  "smpte240m",
  "linear",
  "iec61966-2-1",
  "iec61966-2-4",
  "bt2020-10",
  "bt2020-12",
]);

function isStillImageOrAttachment(
  filePath: string,
  formatName: string | undefined,
  video: FfprobeStream,
  durationSeconds: number,
): boolean {
  if (video.disposition?.attached_pic === 1) return true;
  const fmt = (formatName ?? "").toLowerCase();
  if (fmt.includes("image2") || fmt.endsWith("_pipe") || fmt === "svg_pipe" || fmt === "ico") {
    return true;
  }
  const ext = extname(filePath).toLowerCase();
  const frames = Number(video.nb_frames);
  const hasSingleFrame = Number.isFinite(frames) && frames > 0 && frames <= 1;
  const hasMultiFrame = Number.isFinite(frames) && frames > 1;
  const hasShortDuration = durationSeconds <= 0.1;

  if (STILL_IMAGE_EXTENSIONS.has(ext) && (hasSingleFrame || (!hasMultiFrame && hasShortDuration))) {
    return true;
  }
  const codec = (video.codec_name ?? "").toLowerCase();
  if (IMAGE_CODECS.has(codec) && !hasMultiFrame) {
    if (hasSingleFrame || hasShortDuration) return true;
    const isAudioContainer =
      AUDIO_EXTENSIONS.has(ext) ||
      fmt.split(",").some((token) => AUDIO_FORMAT_TOKENS.has(token.trim()));
    if (isAudioContainer) return true;
  }
  return false;
}

function parseFrameRate(raw?: string): number | null {
  if (!raw || raw === "0/0") return null;
  const parts = raw.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 1000) / 1000;
    }
  }
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function detectHdrType(stream: FfprobeStream): HdrType {
  const transfer = (stream.color_transfer ?? "").toLowerCase();
  const primaries = (stream.color_primaries ?? "").toLowerCase();
  const space = (stream.color_space ?? "").toLowerCase();
  const hasHdrSideData = (stream.side_data_list ?? []).some((sd) => {
    const t = (sd.side_data_type ?? "").toLowerCase();
    return t.includes("mastering display") || t.includes("content light") || t.includes("dovi");
  });

  if (transfer === "smpte2084" || transfer === "smpte-st-2084") {
    return "pq";
  }
  if (transfer === "arib-std-b67") {
    return "hlg";
  }
  if (hasHdrSideData) {
    return "bt2020";
  }
  if (transfer && SDR_TRANSFERS.has(transfer)) {
    return "sdr";
  }
  if (primaries === "bt2020" || space.startsWith("bt2020")) {
    return "bt2020";
  }
  return "sdr";
}

function parsePositiveNumber(raw: unknown): number | null {
  const num = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function buildTagMap(...sources: Array<Record<string, string> | undefined>): Map<string, string> {
  const map = new Map<string, string>();
  for (const src of sources) {
    if (!src) continue;
    for (const [k, v] of Object.entries(src)) {
      if (typeof v !== "string") continue;
      const trimmed = v.trim();
      if (!trimmed) continue;
      const key = k.toLowerCase();
      if (!map.has(key)) {
        map.set(key, trimmed);
      }
    }
  }
  return map;
}

function combineMakeModel(make: string | undefined, model: string | undefined): string | null {
  if (make && model) {
    if (model.toLowerCase().startsWith(make.toLowerCase())) {
      return model;
    }
    return `${make} ${model}`;
  }
  return model ?? make ?? null;
}

function parseDeviceMetadata(tags: Map<string, string>): string | null {
  return (
    combineMakeModel(tags.get("com.apple.quicktime.make"), tags.get("com.apple.quicktime.model")) ??
    combineMakeModel(tags.get("com.android.manufacturer"), tags.get("com.android.model")) ??
    combineMakeModel(tags.get("make"), tags.get("model")) ??
    tags.get("com.xiaomi.product.marketname") ??
    tags.get("device_model") ??
    tags.get("camera_model_name") ??
    tags.get("device") ??
    tags.get("camera") ??
    null
  );
}

function parseSoftwareMetadata(tags: Map<string, string>): string | null {
  return (
    tags.get("com.apple.quicktime.software") ??
    tags.get("software") ??
    tags.get("writing_application") ??
    tags.get("com.android.version") ??
    tags.get("encoder") ??
    null
  );
}

function parseCapturedAt(tags: Map<string, string>): string | null {
  return (
    tags.get("com.apple.quicktime.creationdate") ??
    tags.get("creation_time") ??
    tags.get("date") ??
    null
  );
}

function parseBitDepth(video: FfprobeStream): number | null {
  const raw = parsePositiveNumber(video.bits_per_raw_sample);
  if (raw) return raw;
  const pixFmt = (video.pix_fmt ?? "").toLowerCase();
  if (!pixFmt) return null;
  if (pixFmt.includes("16") || pixFmt.startsWith("p016")) return 16;
  if (pixFmt.includes("12") || pixFmt.startsWith("p012")) return 12;
  if (pixFmt.includes("10") || pixFmt.startsWith("p010")) return 10;
  if (
    pixFmt === "yuv420p" ||
    pixFmt === "yuvj420p" ||
    pixFmt === "yuv422p" ||
    pixFmt === "yuv444p" ||
    pixFmt === "nv12" ||
    pixFmt === "nv21"
  ) {
    return 8;
  }
  return null;
}

function parseLuminanceValue(raw?: string): number | null {
  if (!raw) return null;
  const parts = raw.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      return Math.round(num / den);
    }
  }
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : null;
}

function parsePeakNits(sideDataList?: FfprobeSideData[]): number | null {
  if (!sideDataList) return null;
  let masteringMax: number | null = null;
  for (const sd of sideDataList) {
    const type = (sd.side_data_type ?? "").toLowerCase();
    if (
      type.includes("content light") &&
      typeof sd.max_content === "number" &&
      sd.max_content > 0
    ) {
      return Math.round(sd.max_content);
    }
    if (type.includes("mastering display") && sd.max_luminance) {
      masteringMax = parseLuminanceValue(sd.max_luminance);
    }
  }
  return masteringMax;
}

function parseDolbyVisionProfile(sideDataList?: FfprobeSideData[]): number | null {
  if (!sideDataList) return null;
  for (const sd of sideDataList) {
    const type = (sd.side_data_type ?? "").toLowerCase();
    if ((type.includes("dovi") || type.includes("dolby")) && typeof sd.dv_profile === "number") {
      return sd.dv_profile;
    }
  }
  return null;
}

const probeInternal = (
  filePath: string,
  allowAudioOnly: boolean,
  toolchainPaths?: ToolchainPaths,
): Effect.Effect<MediaInfo, ProbeError | ToolchainError, ToolchainService> =>
  Effect.gen(function* () {
    const fileStats = yield* Effect.tryPromise({
      try: () => stat(filePath),
      catch: (cause) =>
        new ProbeError({
          filePath,
          message: `Cannot read file: ${filePath}`,
          cause,
        }),
    });

    if (!fileStats.isFile()) {
      return yield* new ProbeError({
        filePath,
        message: `Path is not a file: ${filePath}`,
      });
    }

    const { ffprobePath } = toolchainPaths ?? (yield* (yield* ToolchainService).ensure());

    const procResult = yield* Effect.tryPromise({
      try: async (signal) => {
        const proc = spawnProcess(
          ffprobePath,
          ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", filePath],
          { stdout: "pipe", stderr: "pipe", signal },
        );
        const [stdout, stderr, exitCode] = await Promise.all([
          readStreamToString(proc.stdout),
          readStreamToString(proc.stderr),
          proc.exited,
        ]);
        return { stdout, stderr, exitCode };
      },
      catch: (cause) =>
        new ProbeError({
          filePath,
          message: `Failed executing ffprobe on ${basename(filePath)}`,
          cause,
        }),
    });

    if (procResult.exitCode !== 0) {
      return yield* new ProbeError({
        filePath,
        message: procResult.stderr.trim() || `ffprobe exited with code ${procResult.exitCode}`,
      });
    }

    let parsed: FfprobeOutput;
    try {
      parsed = JSON.parse(procResult.stdout) as FfprobeOutput;
    } catch (cause) {
      return yield* new ProbeError({
        filePath,
        message: "Failed parsing ffprobe JSON output",
        cause,
      });
    }

    const streams = parsed.streams ?? [];
    const rawVideo = streams.find(
      (s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1,
    );
    const audio = streams.find((s) => s.codec_type === "audio");
    const durationSeconds =
      Number(parsed.format?.duration) || Number(rawVideo?.duration) || Number(audio?.duration) || 0;

    const isStillVideo = rawVideo
      ? isStillImageOrAttachment(filePath, parsed.format?.format_name, rawVideo, durationSeconds)
      : false;

    if (isStillVideo && !(allowAudioOnly && audio)) {
      return yield* new ProbeError({
        filePath,
        message: allowAudioOnly ? "Not a video or audio file" : "Not a video file",
      });
    }

    const video = isStillVideo ? undefined : rawVideo;

    const containerExt = extname(filePath).slice(1).trim().toUpperCase();
    const containerFormat =
      containerExt || parsed.format?.format_name?.split(",")[0]?.trim().toUpperCase() || null;

    if (!video) {
      if (!allowAudioOnly || !audio) {
        return yield* new ProbeError({
          filePath,
          message: allowAudioOnly ? "Not a video or audio file" : "Not a video file",
        });
      }

      const tags = buildTagMap(parsed.format?.tags, audio.tags);
      return {
        mediaKind: "audio",
        filePath,
        fileName: basename(filePath),
        fileSizeBytes: fileStats.size,
        durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
        width: 0,
        height: 0,
        fps: null,
        codecName: audio.codec_name ?? "unknown",
        codecProfile: audio.profile ?? null,
        pixelFormat: "audio",
        bitDepth: parsePositiveNumber(audio.bits_per_raw_sample),
        videoBitrateBps: null,
        bitrateBps:
          parsePositiveNumber(audio.bit_rate) ?? parsePositiveNumber(parsed.format?.bit_rate),
        containerFormat,
        colorSpace: "unknown",
        colorTransfer: "unknown",
        colorPrimaries: "unknown",
        hdrType: "sdr",
        isHdr: false,
        hdrPeakNits: null,
        dolbyVisionProfile: null,
        hasAudio: true,
        audioCodec: audio.codec_name ?? null,
        audioChannels: parsePositiveNumber(audio.channels),
        audioSampleRate: parsePositiveNumber(audio.sample_rate),
        device: parseDeviceMetadata(tags),
        software: parseSoftwareMetadata(tags),
        capturedAt: parseCapturedAt(tags),
      };
    }

    const hdrType = detectHdrType(video);
    const tags = buildTagMap(parsed.format?.tags, video.tags, audio?.tags);

    return {
      mediaKind: "video",
      filePath,
      fileName: basename(filePath),
      fileSizeBytes: fileStats.size,
      durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
      width: video.width ?? 0,
      height: video.height ?? 0,
      fps: parseFrameRate(video.avg_frame_rate) ?? parseFrameRate(video.r_frame_rate),
      codecName: video.codec_name ?? "unknown",
      codecProfile: video.profile ?? null,
      pixelFormat: video.pix_fmt ?? "unknown",
      bitDepth: parseBitDepth(video),
      videoBitrateBps: parsePositiveNumber(video.bit_rate),
      bitrateBps: parsePositiveNumber(parsed.format?.bit_rate),
      containerFormat,
      colorSpace: video.color_space ?? "unknown",
      colorTransfer: video.color_transfer ?? "unknown",
      colorPrimaries: video.color_primaries ?? "unknown",
      hdrType,
      isHdr: hdrType !== "sdr",
      hdrPeakNits: parsePeakNits(video.side_data_list),
      dolbyVisionProfile: parseDolbyVisionProfile(video.side_data_list),
      hasAudio: Boolean(audio),
      audioCodec: audio?.codec_name ?? null,
      audioChannels: parsePositiveNumber(audio?.channels),
      audioSampleRate: parsePositiveNumber(audio?.sample_rate),
      device: parseDeviceMetadata(tags),
      software: parseSoftwareMetadata(tags),
      capturedAt: parseCapturedAt(tags),
    };
  });

/**
 * Inspects a video file via `ffprobe` and classifies its HDR color metadata.
 */
export const probeVideo = (
  filePath: string,
): Effect.Effect<MediaInfo, ProbeError | ToolchainError, ToolchainService> =>
  probeInternal(filePath, false);

/**
 * Inspects a video or audio file via `ffprobe`.
 */
export const probeMedia = (
  filePath: string,
): Effect.Effect<MediaInfo, ProbeError | ToolchainError, ToolchainService> =>
  probeInternal(filePath, true);

/**
 * Probes multiple video files concurrently using bounded Effect fibers.
 */
export const probeVideos = (
  filePaths: readonly string[],
): Effect.Effect<MediaInfo[], ProbeError | ToolchainError, ToolchainService> =>
  Effect.gen(function* () {
    const toolchain = yield* ToolchainService;
    const toolchainPaths = yield* toolchain.ensure();
    return yield* Effect.forEach(
      filePaths,
      (filePath) => probeInternal(filePath, false, toolchainPaths),
      { concurrency: 4 },
    );
  });

/**
 * Probes multiple video files concurrently, isolating invalid/non-video file errors per file.
 */
export const probeVideosSettled = (
  filePaths: readonly string[],
): Effect.Effect<ProbeFileResult[], ToolchainError, ToolchainService> =>
  Effect.gen(function* () {
    const toolchain = yield* ToolchainService;
    const toolchainPaths = yield* toolchain.ensure();
    return yield* Effect.forEach(
      filePaths,
      (filePath) =>
        probeInternal(filePath, false, toolchainPaths).pipe(
          Effect.result,
          Effect.map((outcome): ProbeFileResult => {
            if (outcome._tag === "Success") {
              return { ok: true, media: outcome.success };
            }
            return {
              ok: false,
              filePath,
              fileName: basename(filePath),
              message: outcome.failure.message,
            };
          }),
        ),
      { concurrency: 4 },
    );
  });

/**
 * Probes multiple video or audio files concurrently, isolating errors per file.
 */
export const probeMediaSettled = (
  filePaths: readonly string[],
): Effect.Effect<ProbeFileResult[], ToolchainError, ToolchainService> =>
  Effect.gen(function* () {
    const toolchain = yield* ToolchainService;
    const toolchainPaths = yield* toolchain.ensure();
    return yield* Effect.forEach(
      filePaths,
      (filePath) =>
        probeInternal(filePath, true, toolchainPaths).pipe(
          Effect.result,
          Effect.map((outcome): ProbeFileResult => {
            if (outcome._tag === "Success") {
              return { ok: true, media: outcome.success };
            }
            return {
              ok: false,
              filePath,
              fileName: basename(filePath),
              message: outcome.failure.message,
            };
          }),
        ),
      { concurrency: 4 },
    );
  });
