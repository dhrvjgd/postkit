import type {
  PremiereDestination,
  PremiereOutput,
  PremiereProject,
  PremiereStatus,
} from "@postkit/media/rpc";
import { toast } from "svelte-sonner";
import { SvelteSet } from "svelte/reactivity";

import { loadPreferences, savePreferences } from "#lib/preferences.js";
import { desktopRpc } from "#lib/rpc.js";

const preferenceKey = "postkit.premiere";
const saved = loadPreferences(preferenceKey, {
  autoSend: "off",
  destination: "root",
  timeline: false,
});
export type AutoSend = "off" | "premiere" | "all";

type Settings = { autoSend: AutoSend; destination: PremiereDestination; timeline: boolean };

export const premiere = $state<Settings & { status: PremiereStatus }>({
  status: { enabled: false, paired: false, connected: false, project: null },
  autoSend: saved.autoSend === "premiere" || saved.autoSend === "all" ? saved.autoSend : "off",
  destination: saved.destination === "current-bin" ? "current-bin" : "root",
  timeline: saved.timeline === true,
});

export function setPremiereOptions(options: Partial<Settings>) {
  Object.assign(premiere, options);
  savePreferences(preferenceKey, {
    autoSend: premiere.autoSend,
    destination: premiere.destination,
    timeline: premiere.timeline,
  });
}

// A result may be visible both in the queue and in the transcript viewer.
const sending = new SvelteSet<string>();

function resultKey(output: PremiereOutput) {
  if ("outputPath" in output) return output.outputPath;
  if ("outputPaths" in output) return Object.values(output.outputPaths).find(Boolean) ?? "";
  return (
    output.vocalsPath ??
    output.instrumentalPath ??
    Object.values(output.stemPaths ?? {}).find(Boolean) ??
    output.remuxedVideoPath ??
    ""
  );
}

export function sendingToPremiere(output: PremiereOutput) {
  return sending.has(resultKey(output));
}

export function usesTimeline(output: PremiereOutput) {
  // UXP can import SRT files but cannot create a caption track.
  return premiere.timeline && !("outputPaths" in output);
}

export function autoSendToPremiere(output: PremiereOutput, source?: PremiereProject) {
  if (!premiere.status.paired || premiere.autoSend === "off") return;
  if (!source && premiere.autoSend !== "all") return;
  if (source && source.id !== premiere.status.project?.id) {
    toast.warning(
      `Auto-send skipped. Open “${source.name}” in Premiere Pro and send the result manually.`,
    );
    return;
  }
  return sendToPremiere(output);
}

export async function sendToPremiere(output: PremiereOutput) {
  const project = premiere.status.project;
  if (!project) {
    toast.warning("Open a Premiere Pro project and connect the PostKit panel, then send again.");
    return;
  }
  const key = resultKey(output);
  if (sending.has(key)) return;
  sending.add(key);
  try {
    // Omit transcript text and word timings. Only a missing SRT needs the cue list.
    const payload =
      "outputPaths" in output
        ? {
            outputPaths: output.outputPaths,
            segments: output.outputPaths.srt ? [] : output.segments,
          }
        : output;
    const timeline = usesTimeline(output);
    await desktopRpc.sendToPremiere({
      projectId: project.id,
      destination: premiere.destination,
      timeline,
      output: $state.snapshot(payload),
    });
    toast.success(
      timeline
        ? `Added to the timeline in “${project.name}”`
        : `Imported into the Project panel in “${project.name}”`,
    );
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    toast.error(text.replace(/^Error invoking remote method .*?: Error: /, ""));
  } finally {
    sending.delete(key);
  }
}
