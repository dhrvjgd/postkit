import type {
  ClipProjectItem,
  Constants,
  FolderItem,
  premierepro,
  Project,
  ProjectItem,
  Sequence,
  TickTime,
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
  itemIds: Partial<Record<SelectionSource, string>>;
}

export interface ImportRequest {
  id: string;
  projectId: string;
  filePaths: string[];
  destination?: string;
  timeline?: boolean;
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

type SelectedItems = (ProjectItem | null)[];

async function projectItems(ppro: premierepro, project: Project): Promise<SelectedItems> {
  const selection = await ppro.ProjectUtils.getSelection(project);
  return selection ? await selection.getItems() : [];
}

async function timelineItems(project: Project): Promise<SelectedItems> {
  const sequence = await project.getActiveSequence();
  const selection = sequence && (await sequence.getSelection());
  if (!selection) return [];
  const items: SelectedItems = [];
  for (const track of await selection.getTrackItems()) {
    try {
      items.push(await track.getProjectItem());
    } catch {
      items.push(null); // Transitions may have no backing project item.
    }
  }
  return items;
}

function itemIds(items: SelectedItems): string {
  return JSON.stringify(items.map((item) => item?.getId()));
}

export async function getSelection(
  ppro: premierepro,
  project: Project | null,
  trigger?: SelectionSource | "poll",
  previous?: Selection | null,
): Promise<Selection | null> {
  if (!project) return null;
  const last = previous?.project.id === project.guid.toString() ? previous : null;
  const ids = { ...last?.itemIds };
  let source: SelectionSource;
  let items: SelectedItems;
  if (trigger === "Project" || trigger === "Timeline") {
    // An event identifies its panel, including an explicit deselection. Leave
    // the other panel's IDs intact so a missed event there is still detectable.
    source = trigger;
    items = source === "Project" ? await projectItems(ppro, project) : await timelineItems(project);
    ids[source] = itemIds(items);
    // A late clear from the inactive panel must not hide the current selection.
    if (last && last.source !== source && !items.length) return { ...last, itemIds: ids };
  } else {
    // Premiere can keep both panels selected. Source IDs are stable across
    // reads even when Premiere returns new object references.
    const [bin, sequence] = await Promise.allSettled([
      projectItems(ppro, project),
      timelineItems(project),
    ]);
    if (bin.status === "fulfilled") ids.Project = itemIds(bin.value);
    if (sequence.status === "fulfilled") ids.Timeline = itemIds(sequence.value);
    if (
      trigger === "poll" &&
      last &&
      ids.Project === last.itemIds.Project &&
      ids.Timeline === last.itemIds.Timeline
    )
      return last;

    // An event can beat the initial poll. Establish a baseline for the other
    // panel before treating its existing highlight as a change.
    const changed = (panel: SelectionSource) =>
      !last || (last.itemIds[panel] !== undefined && ids[panel] !== last.itemIds[panel]);
    source = last?.source ?? "Project";
    if (changed("Project") && bin.status === "fulfilled" && bin.value.length) source = "Project";
    else if (changed("Timeline") && sequence.status === "fulfilled" && sequence.value.length)
      source = "Timeline";
    const result = source === "Project" ? bin : sequence;
    if (result.status === "rejected") throw result.reason;
    items = result.value;
  }

  const files = new Map<string, SelectionFile>();
  let skipped = 0;
  for (const item of items) {
    let path: string | undefined;
    let clip: ClipProjectItem | null = null;
    try {
      clip = item && ppro.ClipProjectItem.cast(item);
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
    source,
    itemIds: ids,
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
  const handlers: [
    Constants.ProjectEvent | Constants.SequenceEvent | undefined,
    () => void,
    boolean,
  ][] = [
    [ProjectEvent?.PROJECT_ITEM_SELECTION_CHANGED, () => refresh("Project"), true],
    [SequenceEvent?.SELECTION_CHANGED, () => refresh("Timeline"), false],
    [ProjectEvent?.ACTIVATED, () => refresh(), true],
    [ProjectEvent?.CLOSED, () => refresh(), false],
    [SequenceEvent?.ACTIVATED, () => refresh(), false],
    [SequenceEvent?.CLOSED, () => refresh(), false],
  ];
  const remove: (() => void)[] = [];
  for (const [name, handler, capture] of handlers) {
    if (name == null) continue;
    try {
      ppro.EventManager.addGlobalEventListener(name, handler, capture);
      remove.push(() => ppro.EventManager.removeGlobalEventListener(name, handler, capture));
    } catch {
      // The panel also checks for missed selection changes on each bridge poll.
    }
  }
  return () => {
    for (const unsubscribe of remove) unsubscribe();
  };
}

function mediaPath(path: string): string {
  return /^[a-z]:/i.test(path) ? path.replace(/\\/g, "/").toLowerCase() : path;
}

async function prepareTimeline(project: Project, bin: FolderItem) {
  const sequence = await project.getActiveSequence();
  if (!sequence) throw new Error("Open a sequence in Premiere Pro and send again.");
  const playhead = await sequence.getPlayerPosition();
  const existing = new Set((await bin.getItems()).map((item) => item.getId()));
  return { sequence, playhead, bin, existing };
}

async function importedItems(
  ppro: premierepro,
  bin: FolderItem,
  existing: Set<string>,
  paths: string[],
) {
  // importFiles returns only a boolean. Match new items by full path, never by display name.
  const imported = new Map<string, ProjectItem>();
  for (const item of await bin.getItems()) {
    if (existing.has(item.getId())) continue;
    try {
      const path = await ppro.ClipProjectItem.cast(item).getMediaFilePath();
      if (path) imported.set(mediaPath(path), item);
    } catch {
      // A bin or another non-media item may have appeared during the import.
    }
  }
  return paths.map((path) => {
    const item = imported.get(mediaPath(path));
    if (!item) throw new Error("Could not locate all imported clips.");
    return item;
  });
}

async function insertAtPlayhead(
  ppro: premierepro,
  project: Project,
  sequence: Sequence,
  playhead: TickTime,
  items: ProjectItem[],
  connected: () => boolean,
) {
  const videoTrack = await sequence.getVideoTrackCount();
  const audioTrack = await sequence.getAudioTrackCount();
  const active = await activeProject(ppro);
  if (
    !active ||
    projectInfo(active).id !== projectInfo(project).id ||
    (await active.getActiveSequence())?.guid.toString() !== sequence.guid.toString() ||
    !connected()
  ) {
    throw new Error("The connection, project, or sequence changed.");
  }

  const editor = ppro.SequenceEditor.getEditor(sequence);
  let inserted = false;
  project.lockedAccess(() => {
    inserted = project.executeTransaction((compound) => {
      // Target new tracks and limit ripple to those tracks. Related stems share one start time.
      for (const [index, item] of items.entries()) {
        const action = editor.createInsertProjectItemAction(
          item,
          playhead,
          videoTrack,
          audioTrack + index,
          true,
        );
        if (!compound.addAction(action)) throw new Error("Premiere rejected a timeline edit.");
      }
    }, "Add PostKit results to timeline");
  });
  if (!inserted) throw new Error("Premiere could not complete the timeline edit.");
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
      : ppro.ProjectItem.cast(await project.getRootItem());
  if (!bin) throw new Error("Choose an import bin in Premiere Pro.");
  const timeline =
    request.timeline === true ? await prepareTimeline(project, ppro.FolderItem.cast(bin)) : null;
  const current = await activeProject(ppro);
  if (!connected() || !current || projectInfo(current).id !== projectId) {
    throw new Error("The connection or active project changed. Send again.");
  }
  if (!(await project.importFiles(filePaths, true, bin, false))) {
    throw new Error("Premiere could not import the files. Check their format and location.");
  }
  if (!timeline) return;
  try {
    const items = await importedItems(ppro, timeline.bin, timeline.existing, filePaths);
    await insertAtPlayhead(ppro, project, timeline.sequence, timeline.playhead, items, connected);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Timeline placement failed.";
    throw new Error(
      `Files imported into the Project panel. ${reason} Check the timeline before retrying.`,
      { cause: error },
    );
  }
}
