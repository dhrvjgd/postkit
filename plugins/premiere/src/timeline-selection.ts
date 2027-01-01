import type { premierepro } from "@adobe/premierepro";

import { activeProject, getSelectedAudioClips, type ProjectInfo } from "./premiere.ts";

interface Timeline {
  projectId: string;
  sequence: ProjectInfo;
  selectedAudioCount: number;
}

// Workflow buttons depend on audible clips in a specific edit. The source-file
// selection used by Send can include Project items and deduplicates linked clips.
export class TimelineSelection {
  private target?: Timeline;
  private revision = 0;

  constructor(private readonly ppro: premierepro) {}

  get current(): Readonly<Timeline> | undefined {
    return this.target;
  }

  // Bind the poll's identity before counting, so a concurrent event reads the
  // new timeline too. Never carry a count between projects or sequences.
  bind(project: ProjectInfo | null, sequence: ProjectInfo | null) {
    this.revision++;
    if (!project || !sequence) {
      this.target = undefined;
    } else if (this.target?.projectId === project.id && this.target.sequence.id === sequence.id) {
      this.target.sequence = sequence;
    } else {
      this.target = { projectId: project.id, sequence, selectedAudioCount: 0 };
    }
  }

  async refresh() {
    const target = this.target;
    if (!target) return;
    const revision = ++this.revision;
    const count = await this.read(target, true);
    if (revision === this.revision && count !== undefined) target.selectedAudioCount = count;
  }

  async checkStart(target: Readonly<Timeline>, selectionOnly: boolean) {
    const count = await this.read(target, selectionOnly);
    if (target !== this.target || count === undefined) {
      throw new Error("The active timeline changed. Review the sequence and try again.");
    }
    if (selectionOnly && !count) throw new Error("Select audio clips on the timeline first.");
  }

  private async activeSequence(target: Readonly<Timeline>) {
    const project = await activeProject(this.ppro);
    if (project?.guid.toString() !== target.projectId) return;
    const sequence = await project.getActiveSequence();
    if (sequence?.guid.toString() === target.sequence.id) return sequence;
  }

  // Only a verified target may start a workflow. An unavailable clip list
  // disables selected-clip workflows without blocking a full mix.
  private async read(target: Readonly<Timeline>, selectionOnly: boolean) {
    try {
      const sequence = await this.activeSequence(target);
      if (!sequence) return;
      if (!selectionOnly) return 0;
      const clips = await getSelectedAudioClips(this.ppro, sequence).catch(() => null);
      if (await this.activeSequence(target)) return clips?.audible.length ?? 0;
    } catch {
      return undefined;
    }
  }
}
