import type {
  AudioCleanupStatus,
  HardwareEncoderInfo,
  QualityPreset,
  TranscribeStatus,
  VideoCodec,
  VocalSeparatorStatus,
} from "./types.js";
import { stepLabels, type Workflow } from "./workflow.js";

interface WorkflowTools {
  hardwareEncoders?: HardwareEncoderInfo[];
  cleanup?: AudioCleanupStatus | null;
  transcribe?: TranscribeStatus | null;
  separator?: VocalSeparatorStatus | null;
}

export function compatibleVideoEncoders(
  encoders: HardwareEncoderInfo[],
  codec: VideoCodec,
  quality: QualityPreset,
) {
  if (codec === "prores") return [];
  return encoders.filter(
    (hw) =>
      Boolean(hw[codec]) &&
      (quality !== "lossless" || hw.backend === "nvenc") &&
      (hw.backend !== "vaapi" || Boolean(hw.vaapiDevice)),
  );
}

type SetupIssue =
  | { tool: "audio-cleanup" | "transcribe" | "fusealign" | "vocal-separator"; message: string }
  | { stepIndex: number; message: string };

/** The editor may still be loading statuses. Launch checks all required tools afresh. */
export function workflowSetupIssue(
  workflow: Workflow,
  { cleanup, transcribe, separator, hardwareEncoders }: WorkflowTools,
): SetupIssue | null {
  for (const [stepIndex, step] of workflow.steps.entries()) {
    if (step.type === "hdr-to-sdr" && hardwareEncoders) {
      const pref = step.encoderPreference ?? "auto";
      if (pref === "auto" || pref === "cpu") continue;
      const compatible = compatibleVideoEncoders(hardwareEncoders, step.codec, step.quality);
      if (!compatible.some((hw) => pref === "gpu" || hw.backend === pref)) {
        return {
          stepIndex,
          message: `Step ${stepIndex + 1} (HDR to SDR) cannot use ${pref.toUpperCase()} with these settings. Switch Encoder to Auto or CPU.`,
        };
      }
      continue;
    }
    let status: AudioCleanupStatus | TranscribeStatus | VocalSeparatorStatus;
    if (step.type === "denoise" && step.modelId && cleanup) {
      const model = cleanup.models.find((m) => m.id === step.modelId);
      if (!model?.installed || (!model.cpuOnly && !cleanup.crispAsrBinaryReady)) {
        return {
          tool: "audio-cleanup",
          message: `Download ${model?.label ?? step.modelId} in Audio Cleanup first.`,
        };
      }
      // DeepFilterNet always runs on CPU, even for an older recipe with a device preference.
      if (model.cpuOnly) continue;
      status = cleanup;
    } else if (step.type === "transcribe" && transcribe) {
      if (
        !transcribe.binaryReady ||
        !transcribe.models.some((model) => model.id === step.modelId && model.installed)
      ) {
        return {
          tool: "transcribe",
          message: "Install Whisper and the selected model in Transcribe.",
        };
      }
      if (
        step.tightWordSync &&
        (!transcribe.aligner?.installed || !transcribe.aligner.binaryReady)
      ) {
        return { tool: "fusealign", message: "Set up FuseAlign in Transcribe for precise sync." };
      }
      status = transcribe;
    } else if (step.type === "isolate" && separator) {
      if (
        !separator.bsRoformerBinaryReady ||
        !separator.models.some((model) => model.id === step.modelId && model.installed)
      ) {
        return {
          tool: "vocal-separator",
          message: "Install the selected model and runtime in Stem Separator.",
        };
      }
      status = separator;
    } else {
      continue;
    }
    if (step.device === "gpu" && !status.devices.some((d) => d.id === "gpu" && d.available)) {
      return {
        stepIndex,
        message: `Step ${stepIndex + 1} (${stepLabels[step.type]}) cannot use the GPU. Switch Device to Auto or CPU.`,
      };
    }
  }
  return null;
}
