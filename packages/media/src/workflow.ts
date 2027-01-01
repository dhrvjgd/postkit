import type {
  AudioOutputFormat,
  CaptionMode,
  CleanupDeviceId,
  CleanupModelId,
  EncoderPreference,
  MediaInfo,
  OutputFormat,
  QualityPreset,
  SeparationDeviceId,
  SeparationModelId,
  SeparationStemId,
  ToneMapAlgorithm,
  TranscribeDeviceId,
  TranscriptOutputFormat,
  VideoCodec,
  WhisperModelId,
} from "./types.js";

export type WorkflowStep =
  | {
      type: "combine";
      mode: "append" | "mix";
      premiereScope?: "selected" | "timeline";
    }
  | {
      type: "denoise";
      reduction: number;
      modelId?: CleanupModelId;
      device?: CleanupDeviceId;
      attenuationDb?: number;
    }
  | { type: "normalize"; loudness: number }
  | {
      type: "isolate";
      modelId: SeparationModelId;
      stem: SeparationStemId;
      device?: SeparationDeviceId;
    }
  | {
      type: "transcribe";
      modelId: WhisperModelId;
      language: string;
      captionMode: CaptionMode;
      format: TranscriptOutputFormat;
      formats?: TranscriptOutputFormat[];
      tightWordSync?: boolean;
      gapless?: boolean;
      translateToEnglish?: boolean;
      device?: TranscribeDeviceId;
    }
  | {
      type: "hdr-to-sdr";
      format: OutputFormat;
      codec: VideoCodec;
      quality: QualityPreset;
      toneMap: ToneMapAlgorithm;
      encoderPreference?: EncoderPreference;
    }
  | { type: "export-audio"; format: AudioOutputFormat }
  | { type: "premiere"; destination: "root" | "current-bin" };

export type StepType = WorkflowStep["type"];

export interface Workflow {
  id: string;
  name: string;
  source: "files" | "timeline";
  steps: WorkflowStep[];
  outputDir: string | null;
  presetPath: string | null;
}

export interface WorkflowStart {
  workflow: Workflow;
  filePaths: string[];
  projectId?: string;
  sequenceId?: string;
  selectionFingerprint?: string;
}

export interface WorkflowProgress {
  step: number;
  percent: number;
  message: string;
}

export interface WorkflowRun extends WorkflowProgress {
  id: string;
  name: string;
  /** The sequence actually received for this run, independent of the panel's live selection. */
  timeline?: { name: string; scope: "timeline" | "selected" };
  presetRequiredFor?: string;
  warning?: string;
  total: number;
  phase: "running" | "importing" | "cancelling" | "completed" | "cancelled" | "failed";
  outputs: string[];
}

export const stepLabels: Record<StepType, string> = {
  combine: "Combine audio",
  denoise: "Audio Cleanup",
  normalize: "Normalize loudness",
  isolate: "Stem Separator",
  transcribe: "Transcribe",
  "hdr-to-sdr": "HDR to SDR",
  "export-audio": "Export audio",
  premiere: "Send to Premiere Pro",
};

export const toneMaps: ToneMapAlgorithm[] = [
  "natural",
  "bt.2446a",
  "spline",
  "hable",
  "bt.2390",
  "mobius",
  "reinhard",
];

export function stemsForModel(model: SeparationModelId): SeparationStemId[] {
  return model === "bs-roformer-sw-6stem"
    ? ["vocals", "drums", "bass", "guitar", "piano", "other"]
    : ["vocals", "instrumental"];
}

export const transcriptFormats: TranscriptOutputFormat[] = ["srt", "vtt", "txt", "json"];

export function transcribeFormats(
  step: Extract<WorkflowStep, { type: "transcribe" }>,
): TranscriptOutputFormat[] {
  return step.formats?.length ? [...new Set(step.formats)] : [step.format];
}

type WorkflowOutput = {
  stepIndex: number;
  count: number;
  sendToPremiere: boolean;
} & (
  | { kind: "media"; format: OutputFormat | AudioOutputFormat }
  | { kind: "transcript"; format: TranscriptOutputFormat }
);

/** Files to keep from each step, in the order shown by the editor. */
export function workflowOutputs(workflow: Workflow, fileCount: number): WorkflowOutput[] {
  const { steps } = workflow;
  const send = steps.at(-1)?.type === "premiere";
  const lastIndex = steps.length - (send ? 2 : 1);
  const last = steps[lastIndex];
  if (!last || last.type === "premiere") return [];

  const outputs: WorkflowOutput[] = [];
  const inputs = workflow.source === "timeline" ? 1 : fileCount;
  const count = steps.some((step) => step.type === "combine") ? 1 : inputs;
  const video = steps[0];
  // Combine changes the audio count only. Every converted video survives.
  if (video?.type === "hdr-to-sdr") {
    outputs.push({
      kind: "media",
      stepIndex: 0,
      format: video.format,
      count: inputs,
      sendToPremiere: send && last.type !== "transcribe",
    });
  }
  if (last.type === "transcribe") {
    const formats = transcribeFormats(last);
    if (send && !formats.includes("srt")) formats.push("srt");
    for (const format of formats) {
      outputs.push({
        kind: "transcript",
        stepIndex: lastIndex,
        format,
        count,
        sendToPremiere: send && format === "srt",
      });
    }
  } else if (last.type !== "hdr-to-sdr") {
    outputs.push({
      kind: "media",
      stepIndex: lastIndex,
      format: last.type === "export-audio" ? last.format : "wav",
      count,
      sendToPremiere: send,
    });
  }
  return outputs;
}

function validStep(step: WorkflowStep): boolean {
  switch (step?.type) {
    case "combine":
      return (
        (step.mode === "append" || step.mode === "mix") &&
        (step.premiereScope === undefined ||
          step.premiereScope === "selected" ||
          step.premiereScope === "timeline")
      );
    case "denoise":
      return (
        Number.isInteger(step.reduction) &&
        step.reduction >= 1 &&
        step.reduction <= 40 &&
        (step.modelId === undefined ||
          ["deepfilternet3", "sidon-v0.1-q8_0"].includes(step.modelId)) &&
        (step.device === undefined || ["auto", "gpu", "cpu"].includes(step.device)) &&
        (step.attenuationDb === undefined ||
          (Number.isInteger(step.attenuationDb) &&
            step.attenuationDb >= 1 &&
            step.attenuationDb <= 100))
      );
    case "normalize":
      return Number.isInteger(step.loudness) && step.loudness >= -30 && step.loudness <= -10;
    case "isolate":
      return (
        ["bs-roformer-anvuew", "melband-roformer-deux", "bs-roformer-sw-6stem"].includes(
          step.modelId,
        ) &&
        stemsForModel(step.modelId).includes(step.stem) &&
        (step.device === undefined || ["auto", "gpu", "cpu"].includes(step.device))
      );
    case "transcribe":
      return (
        ["large-v3-turbo-q5_0", "hindi2hinglish-apex-q8_0"].includes(step.modelId) &&
        typeof step.language === "string" &&
        /^(auto|hi-en|[a-z]{2,3})$/.test(step.language) &&
        ["standard", "short", "word"].includes(step.captionMode) &&
        transcriptFormats.includes(step.format) &&
        (step.formats === undefined ||
          (Array.isArray(step.formats) &&
            step.formats.length > 0 &&
            step.formats.every((f) => transcriptFormats.includes(f)))) &&
        (step.tightWordSync === undefined || typeof step.tightWordSync === "boolean") &&
        (step.gapless === undefined || typeof step.gapless === "boolean") &&
        (step.translateToEnglish === undefined || typeof step.translateToEnglish === "boolean") &&
        (step.device === undefined || ["auto", "gpu", "cpu"].includes(step.device))
      );
    case "hdr-to-sdr":
      return (
        ["h264", "h265", "prores"].includes(step.codec) &&
        ["mp4", "mov", "mkv"].includes(step.format) &&
        ["high", "balanced", "lossless", "low"].includes(step.quality) &&
        toneMaps.includes(step.toneMap) &&
        (step.encoderPreference === undefined ||
          ["auto", "gpu", "cpu", "nvenc", "videotoolbox", "qsv", "vaapi", "amf"].includes(
            step.encoderPreference,
          ))
      );
    case "export-audio":
      return ["wav", "flac", "mp3"].includes(step.format);
    case "premiere":
      return step.destination === "root" || step.destination === "current-bin";
    default:
      return false;
  }
}

// The editor, persisted recipes and worker all use the same ordering and settings rules.
export function workflowIssue(workflow: Workflow): string | null {
  if (
    !workflow ||
    typeof workflow.id !== "string" ||
    !workflow.id ||
    workflow.id.length > 128 ||
    !["files", "timeline"].includes(workflow.source) ||
    ![workflow.presetPath, workflow.outputDir].every(
      (p) => p === null || (typeof p === "string" && p.trim()),
    )
  ) {
    return "Invalid workflow settings.";
  }
  if (typeof workflow.name !== "string" || !workflow.name.trim() || workflow.name.length > 80)
    return "Enter a workflow name of up to 80 characters.";
  const { steps } = workflow;
  if (!Array.isArray(steps) || !steps.length) return "Add a processing step.";
  let combined = false;
  for (const [index, step] of steps.entries()) {
    if (!validStep(step)) return `Check the settings for step ${index + 1}.`;
    switch (step.type) {
      case "combine":
        if (combined) return "Use Combine audio only once.";
        combined = true;
        break;
      case "hdr-to-sdr":
        if (workflow.source !== "files" || index > 0)
          return "HDR to SDR needs local video files and must come first.";
        if (step.codec === "prores" && step.format !== "mov") return "ProRes requires MOV.";
        break;
      case "transcribe":
      case "export-audio":
        if (steps[index + 1] && steps[index + 1]?.type !== "premiere")
          return `Only Send to Premiere Pro can follow ${stepLabels[step.type]}.`;
        break;
      case "premiere":
        if (!index || index !== steps.length - 1)
          return "Place Send to Premiere Pro last, after a processing step.";
        break;
    }
  }
  return null;
}

export function workflowInputIssue(workflow: Workflow, files: readonly MediaInfo[]): string | null {
  if (!files.length) return "Add audio or video to run this workflow.";
  if (
    workflow.source === "files" &&
    workflow.steps.some((s) => s.type === "combine") &&
    files.length < 2
  )
    return "Add at least two files to combine audio.";
  const needsVideo = workflow.steps[0]?.type === "hdr-to-sdr";
  const needsAudio = workflow.steps.some((s) => s.type !== "premiere" && s.type !== "hdr-to-sdr");
  for (const file of files) {
    if (needsVideo && file.mediaKind === "audio") return `${file.fileName} needs a video track.`;
    if (needsAudio && !file.hasAudio) return `${file.fileName} needs an audio track.`;
  }
  return null;
}

/** Explains why a step type cannot be added right now, or `null` when it is available. */
export function stepAvailability(
  type: StepType,
  workflow: Pick<Workflow, "source" | "steps">,
  files: readonly MediaInfo[],
): string | null {
  const timeline = workflow.source === "timeline";
  const has = (target: StepType) => workflow.steps.some((s) => s.type === target);
  switch (type) {
    case "combine":
      if (has("combine")) return "Already added";
      if (timeline) return null;
      if (files.length > 0 && files.some((f) => !f.hasAudio))
        return "Every file needs an audio track";
      if (files.length < 2) return "Attach 2+ files with audio";
      return null;
    case "hdr-to-sdr":
      if (timeline) return "Local video files only";
      if (has("hdr-to-sdr")) return "Already added";
      if (files.some((f) => f.mediaKind === "audio")) return "Needs video files only";
      return null;
    case "transcribe":
      if (has("transcribe")) return "Already added";
      if (has("export-audio")) return "Remove Export audio to add";
      if (!timeline && files.some((f) => !f.hasAudio)) return "Every file needs an audio track";
      return null;
    case "export-audio":
      if (has("export-audio")) return "Already added";
      if (has("transcribe")) return "Remove Transcribe to add";
      if (!timeline && files.some((f) => !f.hasAudio)) return "Every file needs an audio track";
      return null;
    case "premiere":
      if (has("premiere")) return "Already added";
      if (!workflow.steps.some((s) => s.type !== "premiere")) return "Add a processing step first";
      return null;
    case "denoise":
    case "normalize":
    case "isolate":
      if (!timeline && files.some((f) => !f.hasAudio)) return "Every file needs an audio track";
      return null;
  }
}

/** Explains why an existing step in a workflow is inactive or misplaced for the current input. */
export function stepIssue(
  step: WorkflowStep,
  index: number,
  workflow: Pick<Workflow, "source" | "steps">,
  files: readonly MediaInfo[],
): string | null {
  const timeline = workflow.source === "timeline";
  const { steps } = workflow;
  switch (step.type) {
    case "combine":
      if (steps.findIndex((s) => s.type === "combine") !== index) return "Use Combine audio once";
      if (timeline) return null;
      if (files.some((f) => !f.hasAudio)) return "Inactive · Every file needs an audio track";
      if (files.length < 2) return "Inactive · Attach 2+ files with audio";
      return null;
    case "hdr-to-sdr":
      if (timeline) return "Local video files only";
      if (index > 0) return "Must be the first step";
      if (files.some((f) => f.mediaKind === "audio")) return "Inactive · Needs video files only";
      return null;
    case "transcribe":
    case "export-audio":
      if (steps[index + 1] && steps[index + 1]?.type !== "premiere")
        return "Must be the last processing step";
      if (!timeline && files.some((f) => !f.hasAudio))
        return "Inactive · Every file needs an audio track";
      return null;
    case "premiere":
      if (!index || index !== steps.length - 1) return "Place last, after a processing step";
      return null;
    case "denoise":
    case "normalize":
    case "isolate":
      if (!timeline && files.some((f) => !f.hasAudio))
        return "Inactive · Every file needs an audio track";
      return null;
  }
}
