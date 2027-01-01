import { mkdir, rm } from "node:fs/promises";
import { join, parse } from "node:path";

import { Effect } from "effect";

import { cleanupMedia } from "./cleanup.js";
import { convertHdrToSdr } from "./convert.js";
import { probeMediaSettled } from "./probe.js";
import { readStreamToString, spawnProcess } from "./process.js";
import { separateMedia } from "./separate.js";
import { ensureToolchain, toolchainForRun } from "./toolchain.js";
import { transcribeMedia } from "./transcribe.js";
import { stepLabels, workflowInputIssue, workflowIssue, workflowOutputs } from "./workflow.js";
import type { Workflow, WorkflowProgress, WorkflowStep } from "./workflow.js";

export interface WorkflowMediaJob {
  workflow: Workflow;
  filePaths: string[];
  scratch: string;
  sequenceName?: string;
}

export interface WorkflowArtifact {
  path: string;
  stem: string;
  sendToPremiere: boolean;
}

type Clip = { path: string; name: string; duration: number; intermediate?: boolean };
type AudioStep = Extract<
  WorkflowStep,
  { type: "denoise" | "normalize" | "combine" | "export-audio" }
>;

function audioArgs(step: AudioStep, clips: Clip[], path: string): string[] {
  const args = ["-hide_banner", "-nostdin", "-loglevel", "error", "-progress", "pipe:1"];
  for (const clip of clips) args.push("-i", clip.path);
  if (step.type === "combine") {
    // Reset timestamps and match channel layout and rate before joining different containers.
    const inputs = clips.map(
      (_, i) => `[${i}:a:0]aresample=48000,aformat=channel_layouts=stereo,asetpts=N/SR/TB[a${i}]`,
    );
    const streams = clips.map((_, i) => `[a${i}]`).join("");
    const filter =
      step.mode === "append"
        ? `concat=n=${clips.length}:v=0:a=1`
        : `amix=inputs=${clips.length}:duration=longest:dropout_transition=0`;
    args.push("-filter_complex", `${inputs.join(";")};${streams}${filter}[out]`, "-map", "[out]");
  } else {
    args.push("-map", "0:a:0");
    if (step.type === "denoise") args.push("-af", `afftdn=nr=${step.reduction}:tn=1`);
    if (step.type === "normalize") args.push("-af", `loudnorm=I=${step.loudness}:TP=-1.5:LRA=11`);
  }
  const format = step.type === "export-audio" ? step.format : "wav";
  args.push("-ar", "48000");
  if (format === "mp3") args.push("-c:a", "libmp3lame", "-q:a", "0");
  else if (format === "flac") args.push("-c:a", "flac");
  else args.push("-c:a", "pcm_s24le", "-rf64", "auto");
  return [...args, path];
}

async function renderAudio(
  ffmpeg: string,
  step: AudioStep,
  clips: Clip[],
  output: Clip,
  signal: AbortSignal,
  progress: (percent: number) => void,
) {
  const process = spawnProcess(ffmpeg, audioArgs(step, clips, output.path), { signal });
  let pending = "";
  process.stdout?.on("data", (data: Buffer) => {
    const lines = (pending + data.toString()).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("out_time_us=") && output.duration > 0) {
        const seconds = Number(line.slice(12)) / 1e6;
        if (Number.isFinite(seconds))
          progress(Math.min(99, Math.max(0, (100 * seconds) / output.duration)));
      }
    }
  });
  const [code, error] = await Promise.all([process.exited, readStreamToString(process.stderr)]);
  signal.throwIfAborted();
  if (code !== 0)
    throw new Error(
      error.trim().split("\n").slice(-4).join("\n") || "FFmpeg could not process the audio.",
    );
}

// Only final artifacts leave the private scratch folder. Keep original names separate
// from scratch paths so clips from different folders can safely share a filename.
export async function renderWorkflow(
  { workflow, filePaths, scratch, sequenceName }: WorkflowMediaJob,
  signal: AbortSignal,
  onProgress: (progress: WorkflowProgress) => void,
): Promise<WorkflowArtifact[]> {
  const issue = workflowIssue(workflow);
  if (issue) throw new Error(issue);
  signal.throwIfAborted();
  const paths = await Effect.runPromise(ensureToolchain(), { signal });
  const { ffmpegPath } = paths;
  const toolchain = toolchainForRun(paths);
  const results = await Effect.runPromise(
    probeMediaSettled(filePaths).pipe(Effect.provide(toolchain)),
    { signal },
  );
  const files = results.map((result) => {
    if (!result.ok) throw new Error(result.message);
    return result.media;
  });
  const inputIssue = workflowInputIssue(workflow, files);
  if (inputIssue) throw new Error(inputIssue);
  if (
    workflow.source === "timeline" &&
    (files.length !== 1 ||
      files[0]?.mediaKind !== "audio" ||
      !files[0].audioCodec?.startsWith("pcm_") ||
      !files[0].durationSeconds)
  ) {
    throw new Error(
      "Premiere did not render a readable WAV. Check the timeline and export preset.",
    );
  }
  let clips: Clip[] = files.map((file) => ({
    name: sequenceName || parse(file.fileName).name,
    path: file.filePath,
    duration: file.durationSeconds,
  }));
  const outputs = workflowOutputs(workflow, files.length);
  const artifacts: WorkflowArtifact[] = [];
  for (const [i, step] of workflow.steps.entries()) {
    if (step.type === "premiere") break;
    const next: Clip[] = [];
    const stepOutputs = outputs.filter((output) => output.stepIndex === i);
    const media = stepOutputs.find((output) => output.kind === "media");
    const groups = step.type === "combine" ? [clips] : clips.map((clip) => [clip]);
    for (const [j, group] of groups.entries()) {
      signal.throwIfAborted();
      const clip = group[0]!;
      const dir = join(scratch, `${i}-${j}`);
      await mkdir(dir);
      const report = (percent: number, message = stepLabels[step.type]) =>
        onProgress({
          step: i + 1,
          percent: Math.floor((j * 100 + percent) / groups.length),
          message: groups.length > 1 ? `${message} · ${j + 1} of ${groups.length}` : message,
        });
      report(0);
      signal.throwIfAborted();
      const advance = (path: string, suffix: string, duration = clip.duration) => {
        const intermediate = path === clip.path ? clip.intermediate : !media;
        next.push({ path, name: clip.name, duration, intermediate });
        if (media) {
          artifacts.push({
            path,
            stem: `${clip.name}_${suffix}`,
            sendToPremiere: media.sendToPremiere,
          });
        }
      };
      switch (step.type) {
        case "combine": {
          if (workflow.source === "timeline") {
            // Premiere already rendered the selected clips or entire timeline into one WAV.
            advance(clip.path, "combined");
            break;
          }
          const path = join(dir, "audio.wav");
          const duration =
            step.mode === "mix"
              ? Math.max(...group.map((c) => c.duration))
              : group.reduce((sum, c) => sum + c.duration, 0);
          await renderAudio(ffmpegPath, step, group, { ...clip, path, duration }, signal, report);
          advance(path, "combined", duration);
          break;
        }
        case "denoise": {
          if (step.modelId) {
            const result = await Effect.runPromise(
              cleanupMedia(
                {
                  inputPath: clip.path,
                  outputDir: dir,
                  modelId: step.modelId,
                  outputFormat: "wav",
                  device: step.modelId === "deepfilternet3" ? "cpu" : step.device,
                  attenuationDb: step.attenuationDb,
                },
                (p) => report(p.percent, p.message),
              ).pipe(Effect.provide(toolchain)),
              { signal },
            );
            advance(result.outputPath, "clean", clip.duration);
            break;
          }
          const path = join(dir, "audio.wav");
          await renderAudio(
            ffmpegPath,
            step,
            group,
            { ...clip, path, duration: clip.duration },
            signal,
            report,
          );
          advance(path, "clean", clip.duration);
          break;
        }
        case "transcribe": {
          const transcripts = stepOutputs.filter((output) => output.kind === "transcript");
          // JSON transcripts outlive the intermediate WAVs in the scratch directory.
          const source =
            workflow.source === "timeline"
              ? { sequenceName: sequenceName || "Premiere" }
              : clips.length < filePaths.length
                ? { inputPaths: filePaths }
                : { inputPath: filePaths[j]! };
          const result = await Effect.runPromise(
            transcribeMedia(
              {
                inputPath: clip.path,
                outputDir: dir,
                modelId: step.modelId,
                language: step.modelId === "hindi2hinglish-apex-q8_0" ? "en" : step.language,
                captionMode: step.captionMode,
                formats: transcripts.map((output) => output.format),
                tightWordSync: step.tightWordSync,
                gapless: step.gapless,
                translateToEnglish:
                  step.modelId === "hindi2hinglish-apex-q8_0" ? false : step.translateToEnglish,
                device: step.device,
              },
              (p) => report(p.percent, p.message),
              source,
            ).pipe(Effect.provide(toolchain)),
            { signal },
          );
          for (const { format, sendToPremiere } of transcripts) {
            const path = result.outputPaths[format];
            if (!path) throw new Error(`Transcribe did not produce ${format.toUpperCase()}.`);
            artifacts.push({ path, stem: clip.name, sendToPremiere });
          }
          break;
        }
        case "isolate": {
          const result = await Effect.runPromise(
            separateMedia(
              {
                inputPath: clip.path,
                outputDir: dir,
                modelId: step.modelId,
                mode: "both",
                selectedStems: [step.stem],
                outputFormat: "wav",
                wavBitDepth: 24,
                ...(step.device ? { device: step.device } : {}),
              },
              (p) => report(p.percent, p.message),
            ).pipe(Effect.provide(toolchain)),
            { signal },
          );
          const path = result.stemPaths?.[step.stem];
          if (!path) throw new Error("The selected stem was not produced.");
          advance(path, step.stem);
          break;
        }
        case "hdr-to-sdr": {
          const result = await Effect.runPromise(
            convertHdrToSdr(
              {
                format: step.format,
                codec: step.codec,
                quality: step.quality,
                toneMap: step.toneMap,
                ...(step.encoderPreference ? { encoderPreference: step.encoderPreference } : {}),
                inputPath: clip.path,
                outputPath: join(dir, `video.${step.format}`),
              },
              (p) => report(p.percent),
            ).pipe(Effect.provide(toolchain)),
            { signal },
          );
          advance(result.outputPath, "sdr");
          break;
        }
        default: {
          const format = step.type === "export-audio" ? step.format : "wav";
          const path = join(dir, `audio.${format}`);
          await renderAudio(
            ffmpegPath,
            step,
            group,
            { ...clip, path, duration: clip.duration },
            signal,
            report,
          );
          advance(path, step.type === "normalize" ? "normalized" : "audio", clip.duration);
        }
      }
      // Keep original inputs, the SDR deliverable, and timeline pass-throughs intact.
      for (const input of group) {
        if (input.intermediate && input.path !== next.at(-1)?.path) {
          await rm(input.path, { force: true }).catch(() => {});
        }
      }
      report(100);
    }
    clips = next;
  }
  return artifacts;
}
