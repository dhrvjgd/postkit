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
const saved = loadPreferences(preferenceKey, { autoSend: "off", destination: "root" });
export type AutoSend = "off" | "premiere" | "all";

type Settings = { autoSend: AutoSend; destination: PremiereDestination };

export const premiere = $state<Settings & { status: PremiereStatus }>({
  status: { enabled: false, paired: false, connected: false, project: null },
  autoSend: saved.autoSend === "premiere" || saved.autoSend === "all" ? saved.autoSend : "off",
  destination: saved.destination === "current-bin" ? "current-bin" : "root",
});

export function setPremiereOptions(options: Partial<Settings>) {
  Object.assign(premiere, options);
  savePreferences(preferenceKey, {
    autoSend: premiere.autoSend,
    destination: premiere.destination,
  });
}

// A result may be visible both in the queue and in the transcript viewer.
const sending = new SvelteSet<string>();

function resultKey(output: PremiereOutput) {
  if ("outputPath" in output) return output.outputPath;
  if ("outputPaths" in output) return Object.values(output.outputPaths)[0] ?? "";
  return (
    output.vocalsPath ??
    output.instrumentalPath ??
    Object.values(output.stemPaths ?? {})[0] ??
    output.remuxedVideoPath ??
    ""
  );
}

export function sendingToPremiere(output: PremiereOutput) {
  return sending.has(resultKey(output));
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
    await desktopRpc.sendToPremiere({
      projectId: project.id,
      destination: premiere.destination,
      output: $state.snapshot(payload),
    });
    toast.success(`Imported into “${project.name}” in Premiere Pro`);
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    toast.error(text.replace(/^Error invoking remote method .*?: Error: /, ""));
  } finally {
    sending.delete(key);
  }
}
