import type { premierepro } from "@adobe/premierepro";
import { entrypoints, storage, versions } from "uxp";

import {
  activeProject,
  activeSequenceInfo,
  exportTimelineAudio,
  getSelection,
  importOutputs,
  pathsForTool,
  projectInfo,
  watchSelection,
} from "./premiere.ts";
import type { ExportRequest, ImportRequest, Selection, SelectionSource, Tool } from "./premiere.ts";
import { TimelineSelection } from "./timeline-selection.ts";

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const show = (id: string, visible: boolean): void => {
  byId(id).style.display = visible ? "flex" : "none";
};
const message = (text: string): void => {
  byId("message").textContent = text;
};
const legacyTools: Tool[] = ["transcribe", "vocal-separator", "hdr-to-sdr"];
const tools: Tool[] = [...legacyTools, "audio-cleanup"];
const keyName = "postkit-pairing-key";
const validKey = /^[0-9a-f]{32}$/;

interface Session {
  ppro: premierepro;
  key: string;
  saveKey: boolean;
  revision: number;
  timeline: TimelineSelection;
  connected?: boolean;
  sending?: boolean;
  refreshing?: boolean;
  selection: Selection | null;
  handoffTools: Tool[];
  projectId?: string | null;
  workflowKey?: string;
  workflows?: PanelWorkflows;
  unwatch: () => void;
  pollTimer?: ReturnType<typeof setTimeout>;
  refreshTimer?: ReturnType<typeof setTimeout>;
}

let session: Session | undefined;
let panelState: "loading" | "open" | "closed" = "loading";
let boundButton: HTMLButtonElement | undefined;

const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

// UXP supports XHR timeouts even on hosts without AbortController.
function post<T>(
  key: string,
  route: "poll" | "send" | "result" | "workflow",
  body: unknown,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    // UXP can reject numeric hosts. Keep this origin identical to the manifest permission.
    xhr.open("POST", "http://localhost:47831/v1/" + route);
    xhr.setRequestHeader("Authorization", "Bearer " + key);
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.responseType = "json";
    xhr.timeout = route === "send" ? 120000 : 5000;
    xhr.onload = () => {
      const response = xhr.response as { error?: string } | null;
      if (xhr.status >= 200 && xhr.status < 300 && response) {
        resolve(response as T);
      } else {
        const reason =
          xhr.status === 403 && response?.error === "Invalid origin."
            ? "Update the PostKit desktop app to allow this local connection."
            : response?.error || "Unexpected response from PostKit.";
        const error = new Error(reason) as Error & { status?: number };
        error.status = xhr.status;
        reject(error);
      }
    };
    xhr.ontimeout = () => reject(new Error("PostKit timed out. Check the queue in PostKit."));
    xhr.onerror = () =>
      reject(
        new Error(
          "Open PostKit and enable Premiere Pro in Settings. If it’s already enabled, update the PostKit desktop app.",
        ),
      );
    xhr.send(JSON.stringify(body));
  });
}

function renderSelection(selection: Selection | null, error?: string): void {
  const count = selection?.files.length ?? 0;
  const skipped = selection?.skipped ?? 0;
  const name =
    count === 1 ? (selection?.files[0]?.path.split(/[\\/]/).pop() ?? "") : count + " source files";
  byId("source").textContent =
    count && selection?.source ? "Send to PostKit · " + selection.source : "Send to PostKit";
  byId("selection").textContent =
    error ||
    (count
      ? name + (skipped ? " · " + skipped + " skipped" : "")
      : skipped
        ? "Choose online audio or video files."
        : "Select audio or video in the Project panel or timeline.");
  show("actions", count > 0);
  for (const tool of tools) {
    const paths = count && selection ? pathsForTool(selection, tool) : [];
    const available = paths.length > 0 && session?.handoffTools.includes(tool);
    show(tool, Boolean(available));
    byId<HTMLButtonElement>(tool).disabled =
      !available || !session?.connected || Boolean(session.sending);
  }
}

function refresh(trigger?: SelectionSource | "poll"): void {
  const background = trigger === "poll";
  const current = session;
  if (!current) return;
  // A poll must never cancel an event refresh or invalidate a send in progress.
  if (background && (current.refreshTimer !== undefined || current.sending)) return;
  const previous = current.selection;
  if (!background) {
    clearTimeout(current.refreshTimer);
    current.refreshing = true;
    current.revision++;
  }
  const revision = current.revision;
  current.refreshTimer = setTimeout(async () => {
    let next: Selection | null = null;
    let error: string | undefined;
    try {
      next = await getSelection(current.ppro, await activeProject(current.ppro), trigger, previous);
    } catch (err) {
      error = errorMessage(err, "Could not read the selection. Select the clips again.");
    }
    if (current !== session || current.revision !== revision) return;
    current.refreshTimer = undefined;
    current.refreshing = false;
    if (background && (current.sending || (next === previous && !error))) return;
    current.selection = next;
    renderSelection(next, error);
    if (trigger === "Timeline") void refreshWorkflowSelection(current);
  }, 70);
}

async function send(tool: Tool): Promise<void> {
  const current = session;
  if (!current?.connected || !current.selection || current.refreshing || current.sending) return;
  if (!current.handoffTools.includes(tool)) return;
  const { selection, ppro } = current;
  const revision = current.revision;
  current.sending = true;
  renderSelection(selection);
  renderWorkflows(current);
  message("Sending to PostKit…");
  try {
    const filePaths = pathsForTool(selection, tool);
    const active = await activeProject(ppro);
    const project = projectInfo(active);
    const fresh = await getSelection(ppro, active, undefined, selection);
    if (current !== session) return;
    if (
      !filePaths.length ||
      project?.id !== selection.project.id ||
      revision !== current.revision ||
      JSON.stringify(pathsForTool(fresh, tool)) !== JSON.stringify(filePaths)
    ) {
      if (revision === current.revision) refresh();
      throw new Error("The selection changed. Review the files and send again.");
    }
    const reply = await post<{ count: number }>(current.key, "send", { tool, project, filePaths });
    if (current === session) {
      message(
        reply.count + (reply.count === 1 ? " file" : " files") + " queued. Continue in PostKit.",
      );
    }
  } catch (error) {
    if (current === session) message(errorMessage(error, "Could not send to PostKit."));
  } finally {
    current.sending = false;
    if (current === session) {
      renderSelection(current.selection);
      renderWorkflows(current);
    }
  }
}

interface PanelWorkflows {
  items: { id: string; name: string; selectionOnly?: boolean }[];
  busy: boolean;
  message: string;
}

async function refreshWorkflowSelection(current: Session) {
  if (!current.timeline.current) return;
  await current.timeline.refresh();
  if (current === session) renderWorkflows(current);
}

function renderWorkflows(current: Session) {
  const { workflows } = current;
  const timeline = current.timeline.current;
  const { projectId, sequence, selectedAudioCount = 0 } = timeline ?? {};
  show("workflows", Boolean(workflows?.items.length));
  if (!workflows) return;
  const hasSelectionOnly = workflows.items.some((item) => item.selectionOnly);
  const hasFullMix = workflows.items.some((item) => !item.selectionOnly);
  byId("sequence").textContent = !sequence
    ? "Open a sequence to run."
    : hasSelectionOnly && hasFullMix
      ? `${sequence.name} · Full mix or selected clips`
      : hasSelectionOnly
        ? `${sequence.name} · ${
            selectedAudioCount
              ? `${selectedAudioCount} audio ${selectedAudioCount === 1 ? "clip" : "clips"} selected`
              : "Select audio clips"
          }`
        : sequence.name + " · Full mix";
  byId("workflow-status").textContent = workflows.message;
  const connected = Boolean(current.connected);
  const sending = Boolean(current.sending);
  const key = JSON.stringify([
    projectId,
    sequence?.id,
    workflows.items,
    workflows.busy,
    hasSelectionOnly ? selectedAudioCount : 0,
    connected,
    sending,
  ]);
  if (key === current.workflowKey) return;
  current.workflowKey = key;
  const list = byId("recipes");
  list.textContent = "";
  for (const item of workflows.items) {
    const button = document.createElement("sp-button") as HTMLButtonElement;
    button.setAttribute("variant", "primary");
    button.textContent = "Start " + item.name;
    button.disabled =
      !connected ||
      sending ||
      workflows.busy ||
      !sequence ||
      Boolean(item.selectionOnly && !selectedAudioCount);
    button.addEventListener("click", async () => {
      if (
        !timeline ||
        !current.connected ||
        current !== session ||
        current.sending ||
        workflows.busy
      )
        return;
      current.sending = true;
      renderSelection(current.selection);
      renderWorkflows(current);
      try {
        const selectionFingerprint = await current.timeline.checkStart(
          timeline,
          Boolean(item.selectionOnly),
        );
        if (current !== session) return;
        await post(current.key, "workflow", {
          id: item.id,
          projectId: timeline.projectId,
          sequenceId: timeline.sequence.id,
          selectionFingerprint,
        });
        if (current === session) message("Workflow started in PostKit.");
      } catch (error) {
        if (current === session) message(errorMessage(error, "Could not start workflow."));
      } finally {
        current.sending = false;
        if (current === session) {
          renderSelection(current.selection);
          renderWorkflows(current);
        }
      }
    });
    list.appendChild(button);
  }
}

async function receive(current: Session, request: ImportRequest | ExportRequest): Promise<void> {
  const { id } = request;
  const result: { id: string; error?: string; warning?: string } = { id };
  try {
    if ("kind" in request) {
      message("Rendering timeline audio…");
      result.warning = await exportTimelineAudio(current.ppro, request, () => current === session);
      if (current === session) message(result.warning || "Timeline audio rendered.");
    } else {
      await importOutputs(current.ppro, request, () => current === session);
      if (current === session) {
        message(
          request.timeline
            ? "Added to the timeline at the playhead."
            : request.destination === "current-bin"
              ? "Imported into the current bin."
              : "Imported into the project root.",
        );
      }
    }
  } catch (error) {
    result.error = errorMessage(error, "Premiere could not complete the request.");
    if (current === session) message(result.error);
  }
  // Retry only the acknowledgement if the connection dropped after import.
  try {
    await post(current.key, "result", result);
  } catch (error) {
    if (current !== session) return;
    const status = (error as { status?: number } | null)?.status;
    if (status === 401) throw error;
    if (status) {
      message(errorMessage(error, "PostKit could not record the result."));
      return;
    }
    try {
      await post(current.key, "result", result);
    } catch (retryError) {
      if (current !== session) return;
      const retryStatus = (retryError as { status?: number } | null)?.status;
      if (retryStatus === 401 || !retryStatus) throw retryError;
      message(errorMessage(retryError, "PostKit could not record the result."));
    }
  }
}

async function poll(current: Session): Promise<void> {
  let delay = 1500;
  try {
    const active = await activeProject(current.ppro);
    const project = projectInfo(active);
    const supportsWorkflows = Boolean(current.ppro.EncoderManager?.getManager);
    const sequence = supportsWorkflows ? await activeSequenceInfo(active) : null;
    if (current !== session) return;
    const selection = current.timeline.current;
    const selectionFingerprint =
      selection?.projectId === project?.id && selection?.sequence.id === sequence?.id
        ? selection?.selectionFingerprint
        : undefined;
    const {
      request,
      workflows,
      handoffTools = legacyTools,
    } = await post<{
      request: ImportRequest | ExportRequest | null;
      workflows?: PanelWorkflows;
      handoffTools?: Tool[];
    }>(current.key, "poll", {
      project,
      pluginVersion: versions.plugin,
      supportsTimeline: true,
      ...(supportsWorkflows
        ? { supportsWorkflows, supportsSelectionFingerprint: true, sequence, selectionFingerprint }
        : {}),
    });
    if (current !== session) return;
    if (!current.connected || current.projectId !== project?.id) {
      current.projectId = project?.id;
      current.connected = true;
      byId("connection").textContent = "Connected";
      byId("dot").style.backgroundColor = "#4ecc8d";
      message("");
      refresh();
    } else if (project) {
      refresh("poll");
    }
    if (tools.some((tool) => current.handoffTools.includes(tool) !== handoffTools.includes(tool))) {
      current.handoffTools = handoffTools;
      renderSelection(current.selection);
    }
    current.workflows = workflows;
    current.timeline.bind(project, sequence);
    renderWorkflows(current);
    await refreshWorkflowSelection(current);
    if (current !== session) return;
    byId("destination").textContent = project
      ? "Returns go to " + project.name + "."
      : "Open a project to receive files.";
    if (current.saveKey) {
      current.saveKey = false;
      void storage.secureStorage.setItem(keyName, current.key).catch(() => {
        if (current === session)
          message("Connected for this session. Premiere could not save the key.");
      });
    }
    if (request) {
      await receive(current, request);
      delay = "kind" in request ? 0 : 100;
    }
  } catch (error) {
    if (current !== session) return;
    if ((error as { status?: number } | null)?.status === 401) {
      disconnect();
      message(errorMessage(error, "Pair again."));
      return;
    }
    current.connected = false;
    renderSelection(current.selection);
    renderWorkflows(current);
    byId("connection").textContent = "Reconnecting…";
    byId("dot").style.backgroundColor = "#efb14b";
    byId("destination").textContent = "";
    message(errorMessage(error, "Could not reach PostKit."));
  }
  if (current === session) current.pollTimer = setTimeout(() => void poll(current), delay);
}

function connect(key: string, saveKey: boolean): void {
  if (panelState !== "open" || session) return;
  if (!validKey.test(key)) {
    message("Paste the 32-character key from PostKit.");
    return;
  }
  try {
    // Load the native host module directly, only once the user needs it.
    const ppro: premierepro = require("premierepro");
    session = {
      ppro,
      key,
      saveKey,
      revision: 0,
      timeline: new TimelineSelection(ppro),
      selection: null,
      handoffTools: legacyTools,
      unwatch: watchSelection(ppro, refresh),
    };
  } catch (error) {
    message(errorMessage(error, "Could not access Premiere Pro. Restart Premiere and try again."));
    return;
  }
  show("workflows", false);
  show("pair", false);
  show("session", true);
  byId<HTMLInputElement>("key").value = "";
  byId("connection").textContent = "Connecting…";
  byId("dot").style.backgroundColor = "#bdbdbd";
  byId("destination").textContent = "";
  message("");
  renderSelection(null);
  void poll(session);
}

function stop(): void {
  if (!session) return;
  const previous = session;
  session = undefined;
  clearTimeout(previous.pollTimer);
  clearTimeout(previous.refreshTimer);
  previous.unwatch();
}

function disconnect(): void {
  stop();
  void storage.secureStorage.removeItem(keyName).catch(() => {});
  message("");
  show("session", false);
  show("pair", true);
}

function bindControls(button: HTMLButtonElement): void {
  button.addEventListener("click", () => connect(byId<HTMLInputElement>("key").value.trim(), true));
  byId("disconnect").addEventListener("click", disconnect);
  for (const tool of tools) byId(tool).addEventListener("click", () => void send(tool));
  button.disabled = false;
  boundButton = button;
}

async function openPanel(): Promise<void> {
  // The panel callback and HTML parsing can finish in either order.
  if (!document.getElementById("message") || panelState === "open") return;
  const button = byId<HTMLButtonElement>("connect");
  if (boundButton !== button) bindControls(button);
  panelState = "open";
  show("session", false);
  show("pair", true);
  message("");
  try {
    const bytes = await storage.secureStorage.getItem(keyName);
    if (bytes?.length === 32) connect(String.fromCharCode(...bytes), false);
  } catch {
    // Pairing manually still works without a saved key.
  }
}

function closePanel(): void {
  panelState = "closed";
  stop();
}

// UXP requires create when registering plugin-level lifecycle hooks.
function createPlugin(): void {
  if (document.getElementById("message")) {
    void openPanel();
  } else {
    document.addEventListener("DOMContentLoaded", () => {
      if (panelState === "loading") void openPanel();
    });
  }
}

entrypoints.setup({
  plugin: { create: createPlugin, destroy: closePanel },
  panels: {
    postkit: {
      show() {
        if (panelState === "closed") panelState = "loading";
        void openPanel();
      },
      hide: closePanel,
      destroy: closePanel,
    },
  },
});
