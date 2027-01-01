import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join } from "node:path";

import {
  getAudioCleanupStatus,
  getTranscribeStatus,
  getVocalSeparatorStatus,
  publishOutput,
  type renderWorkflow,
  type Workflow,
  type WorkflowArtifact,
  workflowIssue,
  type WorkflowRun,
  workflowSetupIssue,
  type WorkflowStart,
} from "@postkit/media";
import { Effect } from "effect";

import { checkMediaFile } from "./premiere-output.js";
import {
  type PremiereBridge,
  PremiereExportCancelledError,
  PremiereExportUnconfirmedError,
} from "./premiere.js";

interface Options {
  config: string;
  defaultOutput: string;
  premiere: Pick<PremiereBridge, "status" | "exportAudio" | "importWorkflow">;
  render: typeof renderWorkflow;
  publish: (run: WorkflowRun) => void;
  updating: () => boolean;
}

export async function findWavPreset(
  root = process.platform === "darwin"
    ? "/Applications"
    : join(process.env.ProgramFiles || "C:\\Program Files", "Adobe"),
): Promise<string | null> {
  const apps = (await readdir(root).catch(() => []))
    .filter((name) => /^Adobe (Premiere (Pro )?|Media Encoder )/i.test(name))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  for (const app of apps) {
    const folder = join(root, app);
    const candidates = [folder, join(folder, "Contents"), join(folder, app + ".app", "Contents")];
    for (const base of candidates) {
      const presets = join(base, "MediaIO", "systempresets", "3F3F3F3F_57415645");
      const names = (await readdir(presets).catch(() => [])).filter((name) => /\.epr$/i.test(name));
      const file =
        names.find((name) => /48.*16/.test(name)) ??
        names.find((name) => /48/.test(name)) ??
        names[0];
      if (file) return join(presets, file);
    }
  }
  return null;
}

function timelineExportScope(workflow: Workflow): "timeline" | "selected" {
  const combine = workflow.steps.find((step) => step.type === "combine");
  return combine && (combine.premiereScope ?? "selected") === "selected" ? "selected" : "timeline";
}

function normalizeWorkflow(workflow: Workflow): Workflow {
  const outputDir =
    typeof workflow.outputDir === "string" ? workflow.outputDir.trim() || null : workflow.outputDir;
  const presetPath =
    typeof workflow.presetPath === "string"
      ? workflow.presetPath.trim() || null
      : workflow.presetPath;
  return { ...workflow, outputDir, presetPath };
}

function validate(workflow: Workflow) {
  const issue = workflowIssue(workflow);
  if (issue) throw new Error(issue);
  if (workflow.outputDir && !isAbsolute(workflow.outputDir))
    throw new Error("Choose an output folder.");
  if (
    workflow.presetPath &&
    (!isAbsolute(workflow.presetPath) || !/\.epr$/i.test(workflow.presetPath))
  ) {
    throw new Error("Choose a Premiere WAV preset.");
  }
}

async function checkWorkflowSetup(workflow: Workflow, signal: AbortSignal) {
  const { steps } = workflow;
  const [cleanup, transcribe, separator] = await Promise.all([
    steps.some((step) => step.type === "denoise" && step.modelId)
      ? Effect.runPromise(getAudioCleanupStatus(), { signal })
      : undefined,
    steps.some((step) => step.type === "transcribe")
      ? Effect.runPromise(getTranscribeStatus(), { signal })
      : undefined,
    steps.some((step) => step.type === "isolate")
      ? Effect.runPromise(getVocalSeparatorStatus(), { signal })
      : undefined,
  ]);
  const issue = workflowSetupIssue(workflow, { cleanup, transcribe, separator });
  if (issue) throw new Error(issue.message);
}

async function saveOutput(folder: string, artifact: WorkflowArtifact, signal: AbortSignal) {
  // A sequence name can contain separators, reserved characters and Windows device names.
  let stem =
    artifact.stem
      .replace(/[<>:"/\\|?*\p{Cc}]/gu, "_")
      .slice(0, 140)
      .replace(/[. ]+$/, "") || "PostKit";
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem)) stem = "_" + stem;
  return publishOutput(artifact.path, join(folder, stem + extname(artifact.path)), signal);
}

export class Workflows {
  private saved: Workflow[] = [];
  private loadError?: string;
  private run: WorkflowRun | null = null;
  private controller?: AbortController;
  private timelineRun = false;
  private awaitingPremiereExport = false;
  private task?: Promise<void>;

  constructor(private options: Options) {
    try {
      const data: Workflow[] = JSON.parse(readFileSync(options.config, "utf8"));
      if (!Array.isArray(data)) throw new Error("Invalid workflow list.");
      const normalized = data.map(normalizeWorkflow);
      normalized.forEach(validate);
      this.saved = normalized;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.loadError = "Could not read saved workflows. Check " + options.config;
      }
    }
  }

  get busy() {
    return Boolean(this.controller);
  }
  get state() {
    if (this.loadError) throw new Error(this.loadError);
    return { workflows: this.saved, run: this.run };
  }

  private write(workflows: Workflow[]) {
    if (this.loadError) throw new Error(this.loadError);
    const temp = this.options.config + ".tmp-" + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(workflows, null, 2), { mode: 0o600, flag: "wx" });
      renameSync(temp, this.options.config);
      this.saved = workflows;
      return workflows;
    } finally {
      rmSync(temp, { force: true });
    }
  }

  save(workflow: Workflow) {
    const normalized = normalizeWorkflow(workflow);
    validate(normalized);
    const others = this.saved.filter((item) => item.id !== normalized.id);
    const name = normalized.name.trim();
    if (others.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
      throw new Error("A workflow already has this name.");
    }
    return this.write([{ ...normalized, name }, ...others]);
  }

  delete(id: string) {
    return this.write(this.saved.filter((item) => item.id !== id));
  }

  // A paired panel may launch a saved timeline recipe by ID only. No paths or steps
  // supplied over localhost are accepted, and the recipe stays on the desktop.
  panel() {
    return {
      items: this.saved
        .filter((item) => item.source === "timeline")
        .map((item) => ({
          id: item.id,
          name: item.name,
          ...(timelineExportScope(item) === "selected" ? { selectionOnly: true } : {}),
        })),
      busy: this.busy,
      message:
        this.timelineRun && this.run
          ? `${this.run.name} · ${this.run.phase === "failed" ? "Check PostKit for the error." : this.run.message}`
          : this.busy
            ? "Another workflow is running."
            : "",
    };
  }

  startSaved(id: string, projectId: string, sequenceId: string, selectionFingerprint?: string) {
    const workflow = this.saved.find((item) => item.id === id && item.source === "timeline");
    if (!workflow) throw new Error("This timeline workflow is no longer available.");
    this.start({ workflow, projectId, sequenceId, selectionFingerprint, filePaths: [] });
  }

  private update(patch: Partial<WorkflowRun>) {
    if (!this.run) return;
    this.run = { ...this.run, ...patch };
    this.publish(this.run);
  }

  private publish(run: WorkflowRun) {
    try {
      this.options.publish(run);
    } catch (error) {
      // A closing renderer must not prevent starting, cancelling or releasing a job.
      console.error("Failed to publish workflow status:", error);
    }
  }

  start(input: WorkflowStart) {
    if (this.busy || this.options.updating())
      throw new Error("Wait for the current workflow or update to finish.");
    const { filePaths, projectId, sequenceId } = input;
    const workflow = normalizeWorkflow(input.workflow);
    validate(workflow);
    const timeline = workflow.source === "timeline";
    const { status } = this.options.premiere;
    if (timeline || workflow.steps.at(-1)?.type === "premiere") {
      if (!status.connected || !projectId || projectId !== status.project?.id) {
        throw new Error("Open the original Premiere Pro project and connect the PostKit panel.");
      }
    }
    if (timeline) {
      if (!status.supportsWorkflows || !sequenceId || sequenceId !== status.sequence?.id) {
        throw new Error("Open the original sequence and connect the updated PostKit panel.");
      }
      if (timelineExportScope(workflow) === "selected") {
        if (!status.supportsSelectionFingerprint)
          throw new Error("Update the Premiere panel before exporting selected clips.");
        if (!input.selectionFingerprint)
          throw new Error(
            "Select audio clips and wait for the updated PostKit panel to report the selection.",
          );
      }
    } else if (
      !Array.isArray(filePaths) ||
      !filePaths.length ||
      filePaths.some((path) => typeof path !== "string")
    ) {
      throw new Error("Add files to the workflow.");
    }
    this.timelineRun = timeline;
    this.controller = new AbortController();
    this.run = {
      id: randomUUID(),
      name: workflow.name,
      phase: "running",
      total: workflow.steps.length,
      step: 0,
      message: "Checking inputs…",
      percent: 0,
      outputs: [],
    };
    this.publish(this.run);
    this.task = this.execute(
      { ...input, workflow },
      this.controller.signal,
      timeline ? status.sequence!.name : undefined,
    );
  }

  async stop() {
    this.cancel();
    await this.task;
  }

  cancel(id = this.run?.id) {
    if (
      !this.controller ||
      this.controller.signal.aborted ||
      this.run?.id !== id ||
      this.run?.phase === "importing"
    )
      return;
    this.update({
      phase: "cancelling",
      message: this.awaitingPremiereExport
        ? "Cancelling… If Premiere is rendering, cancel the export there."
        : "Cancelling…",
    });
    this.controller.abort();
  }

  private async execute(input: WorkflowStart, signal: AbortSignal, sequenceName?: string) {
    const { workflow, projectId, sequenceId } = input;
    const { premiere, render, defaultOutput } = this.options;
    const timeline = workflow.source === "timeline";
    const folder = workflow.outputDir || (timeline ? defaultOutput : dirname(input.filePaths[0]!));
    let scratch: string | undefined;
    const outputs: string[] = [];
    let completion: Partial<WorkflowRun>;
    let preserveScratch = false;
    try {
      await checkWorkflowSetup(workflow, signal);
      signal.throwIfAborted();
      if (!timeline) await Promise.all(input.filePaths.map(checkMediaFile));
      await mkdir(folder, { recursive: true });
      signal.throwIfAborted();
      scratch = await mkdtemp(join(tmpdir(), "postkit-workflow-"));
      let filePaths = input.filePaths;
      let received: WorkflowRun["timeline"];
      if (timeline) {
        const presetPath = workflow.presetPath || (await findWavPreset());
        if (!presetPath || !(await stat(presetPath).catch(() => null))?.isFile()) {
          throw new Error(
            "Open this workflow and choose a Waveform Audio (.epr) preset under Premiere, then run again.",
          );
        }
        signal.throwIfAborted();
        const outputPath = join(scratch, "timeline.wav");
        const scope = timelineExportScope(workflow);
        this.update({ message: "Rendering timeline audio in Premiere Pro…" });
        this.awaitingPremiereExport = true;
        const warning = await premiere.exportAudio(
          {
            projectId: projectId!,
            sequenceId: sequenceId!,
            outputPath,
            presetPath,
            scope,
            ...(scope === "selected" ? { selectionFingerprint: input.selectionFingerprint } : {}),
          },
          signal,
        );
        this.awaitingPremiereExport = false;
        if (warning) this.update({ warning });
        filePaths = [outputPath];
        await checkMediaFile(outputPath);
        signal.throwIfAborted();
        received = { name: sequenceName!, scope };
        this.update({ message: "Checking timeline audio…" });
      }
      signal.throwIfAborted();
      const files = await render({ workflow, filePaths, scratch, sequenceName }, signal, (p) => {
        // The worker reports its first step only after probing and validating the WAV.
        if (!signal.aborted) this.update({ ...p, timeline: received });
      });
      if (!files.length) throw new Error("The workflow produced no output.");
      const imports: string[] = [];
      for (const file of files) {
        const path = await saveOutput(folder, file, signal);
        outputs.push(path);
        if (file.sendToPremiere) imports.push(path);
      }
      signal.throwIfAborted();
      const last = workflow.steps.at(-1);
      if (last?.type === "premiere") {
        this.update({
          phase: "importing",
          outputs,
          step: workflow.steps.length,
          percent: 0,
          message: "Importing into Premiere Pro…",
        });
        await premiere.importWorkflow(projectId!, imports, last.destination);
      }
      completion = { phase: "completed", message: "Workflow complete", percent: 100 };
    } catch (error) {
      preserveScratch = error instanceof PremiereExportUnconfirmedError;
      const message = error instanceof Error ? error.message : String(error);
      if (preserveScratch && scratch)
        this.update({
          warning: `Premiere export was not confirmed. The temporary folder was retained: ${scratch}. Remove it after Premiere stops rendering.`,
        });
      if (error instanceof PremiereExportCancelledError && error.warning)
        this.update({ warning: error.warning });
      const presetRequiredFor = timeline && /preset/i.test(message) ? workflow.id : undefined;
      completion = signal.aborted
        ? { phase: "cancelled", message: "Workflow cancelled" }
        : { phase: "failed", presetRequiredFor, message };
    } finally {
      this.awaitingPremiereExport = false;
      if (scratch && !preserveScratch)
        await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
    this.controller = undefined;
    this.update({ ...completion, outputs });
  }
}
