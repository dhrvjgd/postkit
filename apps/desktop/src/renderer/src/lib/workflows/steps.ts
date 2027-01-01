import {
  AiMicIcon,
  FileExportIcon,
  Hdr01Icon,
  KeyframesMultipleRemoveIcon,
  MergeIcon,
  SendHorizontalIcon,
  SpeachToTextIcon,
  VolumeHighIcon,
} from "@hugeicons/core-free-icons";
import type { IconSvgElement } from "@hugeicons/svelte";
import {
  type StepType,
  transcribeFormats,
  type Workflow,
  type WorkflowStep,
} from "@postkit/media/rpc";

export const library: Record<
  StepType,
  { icon: IconSvgElement; hint: string; initial: WorkflowStep }
> = {
  combine: {
    icon: MergeIcon,
    hint: "Join local clips or timeline layers",
    initial: { type: "combine", mode: "append", premiereScope: "selected" },
  },
  denoise: {
    icon: AiMicIcon,
    hint: "Reduce steady background noise",
    initial: { type: "denoise", reduction: 12 },
  },
  normalize: {
    icon: VolumeHighIcon,
    hint: "Set a target volume",
    initial: { type: "normalize", loudness: -16 },
  },
  isolate: {
    icon: KeyframesMultipleRemoveIcon,
    hint: "Keep vocals or an instrument",
    initial: { type: "isolate", modelId: "bs-roformer-anvuew", stem: "vocals", device: "auto" },
  },
  transcribe: {
    icon: SpeachToTextIcon,
    hint: "Create captions or a transcript",
    initial: {
      type: "transcribe",
      modelId: "large-v3-turbo-q5_0",
      language: "auto",
      captionMode: "standard",
      format: "srt",
      formats: ["srt"],
      tightWordSync: false,
      gapless: false,
      translateToEnglish: false,
      device: "auto",
    },
  },
  "hdr-to-sdr": {
    icon: Hdr01Icon,
    hint: "Tone map video",
    initial: {
      type: "hdr-to-sdr",
      format: "mp4",
      codec: "h264",
      quality: "balanced",
      toneMap: "natural",
      encoderPreference: "auto",
    },
  },
  "export-audio": {
    icon: FileExportIcon,
    hint: "Save WAV, FLAC or MP3",
    initial: { type: "export-audio", format: "wav" },
  },
  premiere: {
    icon: SendHorizontalIcon,
    hint: "Import the final result",
    initial: { type: "premiere", destination: "root" },
  },
};

export function stepSummary(step: WorkflowStep, source: Workflow["source"] = "files") {
  switch (step.type) {
    case "combine":
      if (source === "timeline") {
        return (step.premiereScope ?? "selected") === "selected"
          ? "Selected clips · First to last"
          : "Entire timeline";
      }
      return step.mode === "append" ? "One after another" : "Mix together";
    case "denoise":
      if (step.modelId === "deepfilternet3") return "DeepFilterNet3";
      if (step.modelId === "sidon-v0.1-q8_0") return "Sidon v0.1 q8_0";
      return `${step.reduction} dB`;
    case "normalize":
      return `${step.loudness} LUFS`;
    case "isolate":
      return step.stem[0].toUpperCase() + step.stem.slice(1);
    case "transcribe": {
      const lang =
        step.modelId === "hindi2hinglish-apex-q8_0"
          ? "Hinglish"
          : step.language === "auto"
            ? "Auto-detect"
            : step.language.toUpperCase();
      const formats = transcribeFormats(step)
        .map((f) => f.toUpperCase())
        .join(", ");
      const flags = [
        step.tightWordSync && "Sync",
        step.gapless && "No Gaps",
        step.translateToEnglish && "EN",
      ].filter(Boolean);
      return [lang, formats, ...flags].join(" · ");
    }
    case "hdr-to-sdr":
      return `${step.format.toUpperCase()} · ${step.codec.toUpperCase()}`;
    case "export-audio":
      return step.format.toUpperCase();
    case "premiere":
      return step.destination === "root" ? "Project root" : "Current bin";
  }
}

export function newWorkflow(): Workflow {
  return {
    id: crypto.randomUUID(),
    name: "Untitled workflow",
    source: "files",
    outputDir: null,
    presetPath: null,
    steps: [],
  };
}
