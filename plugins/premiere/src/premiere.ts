import type {
  AudioClipTrackItem,
  ClipProjectItem,
  Constants,
  FolderItem,
  premierepro,
  Project,
  ProjectItem,
  Sequence,
  TickTime,
} from "@adobe/premierepro";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

// Premiere supplies paths to source media. PostKit probes the actual streams on enqueue.
const audio =
  /\.(aac|ac3|aif|aifc|aiff|alac|amr|au|bwf|caf|flac|m4a|m4b|mp2|mp3|oga|ogg|opus|wav|wave|wma)$/i;
const video =
  /\.(3g2|3gp|asf|avi|braw|crm|dv|f4v|flv|m2t|m2ts|m2v|m4v|mkv|mov|mp4|mpe|mpeg|mpg|mts|mxf|r3d|ts|vob|webm|wmv)$/i;

export type Tool = "transcribe" | "vocal-separator" | "hdr-to-sdr" | "audio-cleanup";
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

function mediaPath(path: string): string {
  return /^[a-z]:/i.test(path) ? path.replace(/\\/g, "/").toLowerCase() : path;
}

function isLocalPath(path: unknown): path is string {
  if (typeof path !== "string" || path.includes("\0")) return false;
  if (path.split(/[\\/]/).includes("..")) return false;
  if (/^[A-Za-z]:[\\/]/.test(path)) {
    return !path.slice(2).includes(":");
  }
  return /^\/(?!\/)/.test(path);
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
    if (!isLocalPath(path) || !(audio.test(path) || video.test(path))) {
      skipped++;
      continue;
    }
    const key = mediaPath(path);
    if (files.has(key)) continue; // Linked audio/video and repeated edits.
    const clipWithChannels = clip as ClipWithChannelCount | null;
    let hasAudio = audio.test(path) || !clipWithChannels?.getAudioChannelCount;
    if (!hasAudio) {
      try {
        hasAudio = ((await clipWithChannels?.getAudioChannelCount?.()) ?? 0) > 0;
      } catch {
        // Keep the video available even when Premiere cannot read its audio metadata.
      }
    }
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
  const outputFile = /\.(wav|flac|mp3|mkv|mov|mp4|srt)$/i;
  if (
    !Array.isArray(filePaths) ||
    !filePaths.length ||
    !filePaths.every((path) => isLocalPath(path) && outputFile.test(path))
  ) {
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

export interface ExportRequest {
  kind: "export";
  id: string;
  projectId: string;
  sequenceId: string;
  outputPath: string;
  presetPath: string;
  scope?: "timeline" | "selected";
  selectionFingerprint?: string;
}

interface SelectedAudioClip {
  trackIndex: number;
  start: TickTime;
  end: TickTime;
  sourceId: string;
  sourceIn: TickTime;
  sourceOut: TickTime;
}

async function audioClipSource(item: AudioClipTrackItem) {
  const [source, sourceIn, sourceOut] = await Promise.all([
    item.getProjectItem(),
    item.getInPoint(),
    item.getOutPoint(),
  ]);
  const sourceId = source?.getId()?.toString();
  if (!sourceId || !sourceIn || !sourceOut)
    throw new Error("Premiere could not verify the source of a selected audio clip.");
  return { sourceId, sourceIn, sourceOut };
}

async function selectedAudioClip(
  item: AudioClipTrackItem,
  trackIndex: number,
): Promise<SelectedAudioClip> {
  const [start, end, source] = await Promise.all([
    item.getStartTime(),
    item.getEndTime(),
    audioClipSource(item),
  ]);
  return { trackIndex, start, end, ...source };
}

function audioClipKey(clip: SelectedAudioClip): string {
  const time = (value: TickTime) => value.ticks || value.seconds;
  return JSON.stringify([
    clip.trackIndex,
    time(clip.start),
    time(clip.end),
    clip.sourceId,
    time(clip.sourceIn),
    time(clip.sourceOut),
  ]);
}

// Only the digest crosses the bridge, even for a whole edit selected at once.
export function audioSelectionFingerprint(clips: readonly SelectedAudioClip[]): string | undefined {
  if (!clips.length) return undefined;
  const snapshot = clips.map(audioClipKey).sort().join("\n");
  // Hash the JS code units directly so UXP doesn't need a browser TextEncoder.
  const units = new Uint16Array(snapshot.length);
  for (let i = 0; i < units.length; i++) units[i] = snapshot.charCodeAt(i);
  return bytesToHex(sha256(new Uint8Array(units.buffer)));
}

export async function getSelectedAudioClips(
  ppro: premierepro,
  sequence: Sequence | null | undefined,
): Promise<{ totalSelected: number; audible: SelectedAudioClip[] }> {
  if (!sequence?.getAudioTrack) return { totalSelected: 0, audible: [] };
  const trackCount = await sequence.getAudioTrackCount();
  let totalSelected = 0;
  const audible: SelectedAudioClip[] = [];
  if (!trackCount) return { totalSelected, audible };

  // The panel polls this count. Limit host calls to selected items on large edits.
  const first = await sequence.getAudioTrack(0);
  if (first.getMediaType && sequence.getSelection) {
    const selection = await sequence.getSelection();
    const items = selection ? await selection.getTrackItems() : [];
    if (!items.length) return { totalSelected, audible };
    const audioType = (await first.getMediaType()).toString();
    const muted = new Map<number, boolean>();
    for (const item of items) {
      if (
        (await item.getType()) !== ppro.Constants.TrackItemType.CLIP ||
        (await item.getMediaType()).toString() !== audioType
      )
        continue;
      totalSelected++;
      const trackIndex = await item.getTrackIndex();
      if (!muted.has(trackIndex)) {
        const track = trackIndex === 0 ? first : await sequence.getAudioTrack(trackIndex);
        muted.set(trackIndex, await track.isMuted());
      }
      if (muted.get(trackIndex) || (await item.isDisabled())) continue;
      audible.push(await selectedAudioClip(item as AudioClipTrackItem, trackIndex));
    }
    return { totalSelected, audible };
  }

  // Older hosts can only report selection on each track item.
  for (let t = 0; t < trackCount; t++) {
    const track = await sequence.getAudioTrack(t);
    const muted = await track.isMuted();
    const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    for (const item of items) {
      if (!(await item.getIsSelected())) continue;
      totalSelected++;
      if (muted || (await item.isDisabled())) continue;
      audible.push(await selectedAudioClip(item, t));
    }
  }
  return { totalSelected, audible };
}

function spanKey(start: TickTime, end: TickTime): string {
  return `${start.ticks || start.seconds}:${end.ticks || end.seconds}`;
}

async function exportSelectedAudio(
  ppro: premierepro,
  project: Project,
  sequence: Sequence,
  outputPath: string,
  presetPath: string,
  connected: () => boolean,
  selectionFingerprint?: string,
): Promise<{ ok: boolean; warning?: string }> {
  const { totalSelected, audible } = await getSelectedAudioClips(ppro, sequence);
  if (!totalSelected) throw new Error("Select audio clips on the timeline first.");
  if (!audible.length) throw new Error("Unmute and enable at least one selected audio clip.");
  if (!selectionFingerprint)
    throw new Error("Update the PostKit desktop app to v0.4.1 or later to export selected clips.");
  if (audioSelectionFingerprint(audible) !== selectionFingerprint) {
    throw new Error("The selected audio changed. Review the timeline and run again.");
  }

  let minStart = audible[0]!.start;
  let maxEnd = audible[0]!.end;
  const selected = new Map<number, Set<string>>();
  for (const clip of audible) {
    const spans = selected.get(clip.trackIndex) ?? new Set<string>();
    spans.add(spanKey(clip.start, clip.end));
    selected.set(clip.trackIndex, spans);
    if (clip.start.seconds < minStart.seconds) minStart = clip.start;
    if (clip.end.seconds > maxEnd.seconds) maxEnd = clip.end;
  }
  if (maxEnd.seconds <= minStart.seconds) {
    throw new Error("Select non-empty audio clips on the timeline.");
  }

  const beforeIds = new Set((await project.getSequences()).map((s) => s.guid.toString()));
  const projectId = projectInfo(project).id;
  const active = await activeProject(ppro);
  if (
    projectInfo(active)?.id !== projectId ||
    (await activeSequenceInfo(active))?.id !== sequence.guid.toString() ||
    !connected()
  ) {
    throw new Error("The connection, project, or sequence changed.");
  }
  let clonedOk = false;
  project.lockedAccess(() => {
    clonedOk = project.executeTransaction((compound) => {
      if (!compound.addAction(sequence.createCloneAction())) {
        throw new Error("Premiere rejected cloning the sequence for export.");
      }
    }, "PostKit temporary audio export");
  });
  if (!clonedOk) throw new Error("Premiere could not prepare a temporary sequence for export.");

  const created = (await project.getSequences()).filter((s) => !beforeIds.has(s.guid.toString()));
  if (created.length !== 1) {
    throw new Error(
      "Could not uniquely identify the temporary sequence clone for export; no sequences were deleted.",
    );
  }
  const clone = created[0]!;
  let ok = false;
  let failure: unknown;
  let warning: string | undefined;
  const cleanupWarning = `Premiere could not confirm removal of temporary sequence "${clone.name}". Check the project and remove it manually if it remains.`;

  try {
    const trackCount = await clone.getAudioTrackCount();
    const toDisable: AudioClipTrackItem[] = [];
    const matched: SelectedAudioClip[] = [];
    for (let t = 0; t < trackCount; t++) {
      const track = await clone.getAudioTrack(t);
      const selectedOnTrack = selected.get(t);
      if (!selectedOnTrack) {
        if (!(await track.isMuted()) && !(await track.setMute(true))) {
          throw new Error("Premiere could not mute an unselected audio track.");
        }
        continue;
      }
      if (await track.isMuted()) continue;
      const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      for (const item of items) {
        if (await item.isDisabled()) continue;
        const start = await item.getStartTime();
        const end = await item.getEndTime();
        if (selectedOnTrack.delete(spanKey(start, end))) {
          matched.push({ trackIndex: t, start, end, ...(await audioClipSource(item)) });
        } else toDisable.push(item);
      }
    }
    // A replacement take or slip edit can keep exactly the same timeline span.
    if (audioSelectionFingerprint(matched) !== selectionFingerprint) {
      throw new Error("The selected audio changed. Check the timeline and run again.");
    }
    if (toDisable.length) {
      let disabledOk = false;
      project.lockedAccess(() => {
        disabledOk = project.executeTransaction((compound) => {
          for (const item of toDisable) {
            if (!compound.addAction(item.createSetDisabledAction(true))) {
              throw new Error("Premiere rejected disabling an unselected audio clip.");
            }
          }
        }, "PostKit isolate selected audio");
      });
      if (!disabledOk) {
        throw new Error("Premiere could not isolate the selected audio clips.");
      }
    }

    const [oldIn, oldOut] = await Promise.all([clone.getInPoint?.(), clone.getOutPoint?.()]);
    const setOutFirst =
      oldOut != null &&
      minStart.seconds > oldOut.seconds &&
      (oldIn == null || maxEnd.seconds >= oldIn.seconds);
    let rangeOk = false;
    project.lockedAccess(() => {
      rangeOk = project.executeTransaction((compound) => {
        const setIn = () => {
          if (!compound.addAction(clone.createSetInPointAction(minStart))) {
            throw new Error("Premiere rejected setting the export in point.");
          }
        };
        const setOut = () => {
          if (!compound.addAction(clone.createSetOutPointAction(maxEnd))) {
            throw new Error("Premiere rejected setting the export out point.");
          }
        };
        if (setOutFirst) {
          setOut();
          setIn();
        } else {
          setIn();
          setOut();
        }
      }, "PostKit set export range");
    });
    if (!rangeOk) throw new Error("Premiere could not set the selected clip range.");

    if (projectInfo(await activeProject(ppro))?.id !== projectId || !connected()) {
      throw new Error("The connection or project changed.");
    }

    ok = await ppro.EncoderManager.getManager().exportSequence(
      clone,
      ppro.Constants.ExportType.IMMEDIATELY,
      outputPath,
      presetPath,
      false,
    );
  } catch (error) {
    failure = error;
  } finally {
    try {
      const cloneId = clone.guid.toString();
      const current = await activeSequenceInfo(project);
      let canDelete = current !== null && current.id !== cloneId;
      if (current?.id === cloneId && project.setActiveSequence) {
        canDelete =
          Boolean(await project.setActiveSequence(sequence)) &&
          (await activeSequenceInfo(project))?.id === sequence.guid.toString();
      }
      if (
        !canDelete ||
        !(await project.deleteSequence(clone)) ||
        (await project.getSequences()).some((item) => item.guid.toString() === cloneId)
      ) {
        warning = cleanupWarning;
      }
    } catch {
      warning = cleanupWarning;
    }
  }
  if (failure !== undefined) {
    if (warning)
      throw new Error(`${failure instanceof Error ? failure.message : String(failure)} ${warning}`);
    throw failure;
  }
  return { ok, warning };
}

export async function activeSequenceInfo(project: Project | null): Promise<ProjectInfo | null> {
  try {
    const sequence = await project?.getActiveSequence();
    return sequence ? { id: sequence.guid.toString(), name: sequence.name } : null;
  } catch {
    return null;
  }
}

export async function exportTimelineAudio(
  ppro: premierepro,
  request: ExportRequest,
  connected: () => boolean,
): Promise<string | undefined> {
  const { outputPath, presetPath, projectId, sequenceId, scope } = request;
  if (scope !== undefined && scope !== "timeline" && scope !== "selected") {
    throw new Error("Invalid export scope.");
  }
  if (
    !isLocalPath(outputPath) ||
    !/[\\/]postkit-workflow-[\w-]+[\\/]timeline\.wav$/i.test(outputPath) ||
    !isLocalPath(presetPath) ||
    !/\.epr$/i.test(presetPath)
  ) {
    throw new Error("Invalid PostKit temporary WAV or preset path.");
  }
  const project = await activeProject(ppro);
  const sequence = await project?.getActiveSequence();
  if (
    !project ||
    !sequence ||
    projectInfo(project).id !== projectId ||
    sequence.guid.toString() !== sequenceId
  ) {
    throw new Error("The project or sequence changed. Check the timeline and run again.");
  }
  if (!(await sequence.getAudioTrackCount()) || (await sequence.getEndTime()).seconds <= 0) {
    throw new Error("Open a non-empty sequence with audio tracks.");
  }
  const extension = await ppro.EncoderManager.getExportFileExtension(sequence, presetPath);
  if (!/^\.?wav$/i.test(extension)) throw new Error("Choose a Waveform Audio preset in PostKit.");
  const active = await activeProject(ppro);
  if (
    projectInfo(active)?.id !== projectId ||
    (await activeSequenceInfo(active))?.id !== sequenceId ||
    !connected()
  ) {
    throw new Error("The connection, project, or sequence changed.");
  }
  // Selected-layer combine isolates the selected audio clips on a temporary sequence clone
  // from first to last so cuts, fades and effects stay intact without touching the user's edit.
  const { ok, warning } =
    scope === "selected"
      ? await exportSelectedAudio(
          ppro,
          project,
          sequence,
          outputPath,
          presetPath,
          connected,
          request.selectionFingerprint,
        )
      : {
          ok: await ppro.EncoderManager.getManager().exportSequence(
            sequence,
            ppro.Constants.ExportType.IMMEDIATELY,
            outputPath,
            presetPath,
            true,
          ),
          warning: undefined,
        };
  if (!ok)
    throw new Error(
      "Premiere cancelled or failed the audio export. Check the WAV preset." +
        (warning ? " " + warning : ""),
    );
  return warning;
}
