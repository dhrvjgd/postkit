import type {
  AudioClipTrackItem,
  ClipProjectItem,
  Constants,
  premierepro,
  Project,
  ProjectItem,
  VideoClipTrackItem,
} from "@adobe/premierepro";

// Premiere supplies paths to source media. PostKit probes the actual streams on enqueue.
const audio =
  /\.(aac|ac3|aif|aifc|aiff|alac|amr|au|bwf|caf|flac|m4a|m4b|mp2|mp3|oga|ogg|opus|wav|wave|wma)$/i;
const video =
  /\.(3g2|3gp|asf|avi|braw|crm|dv|f4v|flv|m2t|m2ts|m2v|m4v|mkv|mov|mp4|mpe|mpeg|mpg|mts|mxf|r3d|ts|vob|webm|wmv)$/i;

export type Tool = "transcribe" | "vocal-separator" | "hdr-to-sdr";
export type SelectionSource = "Project" | "Timeline";

export interface ProjectInfo {
  id: string;
  name: string;
}

export interface SelectionFile {
  path: string;
  hasAudio: boolean;
  hasVideo: boolean;
}

export interface Selection {
  project: ProjectInfo;
  source: SelectionSource;
  files: SelectionFile[];
  skipped: number;
}

export interface ImportRequest {
  id: string;
  projectId: string;
  filePaths: string[];
  destination?: string;
}

type ClipWithChannelCount = ClipProjectItem & {
  getAudioChannelCount?: () => Promise<number | null>;
};

export function projectInfo(project: Project): ProjectInfo;
export function projectInfo(project: Project | null | undefined): ProjectInfo | null;
export function projectInfo(project: Project | null | undefined): ProjectInfo | null {
  return project ? { id: project.guid.toString(), name: project.name } : null;
}

export async function activeProject(ppro: premierepro): Promise<Project | null> {
  // Premiere may reject getActiveProject() on the home screen.
  try {
    return await ppro.Project.getActiveProject();
  } catch {
    return null;
  }
}

export async function getSelection(
  ppro: premierepro,
  project: Project | null,
  source?: SelectionSource,
): Promise<Selection | null> {
  if (!project) return null;
  let items: (ProjectItem | AudioClipTrackItem | VideoClipTrackItem)[] = [];
  if (source !== "Timeline") {
    const selection = await ppro.ProjectUtils.getSelection(project);
    if (selection) items = await selection.getItems();
  }
  // A project selection can persist while editing the timeline. Prefer the
  // last panel where the selection changed, including when it's cleared.
  const timeline = source === "Timeline" || (!source && !items.length);
  if (timeline) {
    const sequence = await project.getActiveSequence();
    const selection = sequence && (await sequence.getSelection());
    if (selection) items = await selection.getTrackItems();
  }

  const files = new Map<string, SelectionFile>();
  let skipped = 0;
  for (const item of items) {
    let path: string | undefined;
    let clip: ClipProjectItem | null = null;
    try {
      const projectItem = timeline
        ? await (item as AudioClipTrackItem | VideoClipTrackItem).getProjectItem()
        : (item as ProjectItem);
      clip = ppro.ClipProjectItem.cast(projectItem) as ClipProjectItem | null;
      if (
        clip &&
        !(await clip.isOffline()) &&
        !(await clip.isMergedClip?.()) &&
        !(await clip.isMulticamClip?.())
      ) {
        path = await clip.getMediaFilePath();
      }
    } catch {
      // Bins, synthetic items and transitions may have no backing clip.
    }
    if (!path || !(audio.test(path) || video.test(path))) {
      skipped++;
      continue;
    }
    const key = /^[a-z]:/i.test(path) ? path.toLowerCase() : path;
    if (files.has(key)) continue; // Linked audio/video and repeated edits.
    const clipWithChannels = clip as ClipWithChannelCount | null;
    const hasAudio =
      audio.test(path) ||
      !clipWithChannels?.getAudioChannelCount ||
      ((await clipWithChannels.getAudioChannelCount()) ?? 0) > 0;
    files.set(key, { path, hasAudio, hasVideo: video.test(path) });
    if (files.size > 100) throw new Error("Select up to 100 source files at a time.");
  }
  return {
    project: projectInfo(project),
    source: timeline ? "Timeline" : "Project",
    files: Array.from(files.values()),
    skipped,
  };
}

export function pathsForTool(selection: Selection | null, tool: Tool): string[] {
  if (!selection) return [];
  return selection.files
    .filter((file) => (tool === "hdr-to-sdr" ? file.hasVideo : file.hasAudio))
    .map((file) => file.path);
}

export function watchSelection(
  ppro: premierepro,
  refresh: (source?: SelectionSource) => void,
): () => void {
  const { ProjectEvent, SequenceEvent } = ppro.Constants;
  const handlers: [(Constants.ProjectEvent | Constants.SequenceEvent) | undefined, () => void][] = [
    [ProjectEvent?.PROJECT_ITEM_SELECTION_CHANGED, () => refresh("Project")],
    [SequenceEvent?.SELECTION_CHANGED, () => refresh("Timeline")],
    [ProjectEvent?.ACTIVATED, () => refresh()],
    [ProjectEvent?.CLOSED, () => refresh()],
    [SequenceEvent?.ACTIVATED, () => refresh()],
    [SequenceEvent?.CLOSED, () => refresh()],
  ];
  const registered: [Constants.ProjectEvent | Constants.SequenceEvent, () => void][] = [];
  for (const [name, handler] of handlers) {
    if (name == null) continue;
    try {
      ppro.EventManager.addGlobalEventListener(name, handler, true);
      registered.push([name, handler]);
    } catch {
      // Older hosts may not expose every event; the timer below covers selection changes.
    }
  }
  // Older hosts may expose only one of the selection events.
  const timer = handlers
    .slice(0, 2)
    .every(([name, handler]) => registered.some(([n, h]) => n === name && h === handler))
    ? null
    : setInterval(() => refresh(), 1500);
  return () => {
    if (timer !== null) clearInterval(timer);
    for (const [name, handler] of registered) {
      ppro.EventManager.removeGlobalEventListener(name, handler);
    }
  };
}

export async function importOutputs(
  ppro: premierepro,
  request: ImportRequest,
  connected: () => boolean,
): Promise<void> {
  const { filePaths, projectId } = request;
  const validPath = (path: unknown): path is string =>
    typeof path === "string" &&
    /^(?:[a-z]:[\\/]|\/(?!\/))[^:\0]+\.(wav|flac|mp3|mkv|mov|mp4|srt)$/i.test(path);
  if (!Array.isArray(filePaths) || !filePaths.length || !filePaths.every(validPath)) {
    throw new Error("PostKit returned an unsupported file or location.");
  }

  const project = await activeProject(ppro);
  if (!project || projectInfo(project).id !== projectId) {
    throw new Error("Switch back to the destination project and send again.");
  }
  const bin =
    request.destination === "current-bin"
      ? await project.getInsertionBin()
      : await project.getRootItem();
  const current = await activeProject(ppro);
  if (!connected() || !current || projectInfo(current).id !== projectId) {
    throw new Error("The connection or active project changed. Send again.");
  }
  // importFiles targets a project bin. This works without an open sequence.
  if (!bin || !(await project.importFiles(filePaths, true, bin as ProjectItem, false))) {
    throw new Error("Premiere could not import the files. Check their format and location.");
  }
}
