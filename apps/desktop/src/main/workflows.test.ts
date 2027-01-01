import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import * as media from "@postkit/media";
import { renderWorkflow, type Workflow, type WorkflowRun } from "@postkit/media";
import { Effect } from "effect";

import { PremiereBridge } from "./premiere.js";
import { findWavPreset, Workflows } from "./workflows.js";

const project = { id: "project", name: "Test.prproj" };
const sequence = { id: "one", name: "Edited cut" };
const report = {
  project,
  sequence,
  supportsWorkflows: true,
  pluginVersion: "1.2.1",
  supportsSelectionFingerprint: true,
  selectionFingerprint: "selection-A",
};
const start = { id: "audio", projectId: project.id, sequenceId: sequence.id };
let dir: string;
let bridge: PremiereBridge;
let workflows: Workflows;
let recipe: Workflow;
let fixture: string;
let lastScratch: string;
let finish: (run: WorkflowRun) => void;

function restore(render: typeof renderWorkflow = renderWorkflow) {
  workflows = new Workflows({
    config: join(dir, "workflows.json"),
    defaultOutput: join(dir, "exports"),
    premiere: bridge,
    updating: () => false,
    render: (job, signal, onProgress) => {
      lastScratch = job.scratch;
      return render(job, signal, onProgress);
    },
    publish(run) {
      if (["completed", "failed", "cancelled"].includes(run.phase)) finish(run);
    },
  });
}

function completed(): Promise<WorkflowRun> {
  return new Promise((resolve) => {
    finish = resolve;
  });
}

async function post(route: string, body: unknown) {
  const response = await fetch(`http://localhost:${bridge.port}/v1/${route}`, {
    method: "POST",
    headers: { Authorization: "Bearer " + bridge.pairingKey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await response.json()) as {
    request?: { id: string; outputPath: string; filePaths: string[] } | null;
    workflows?: ReturnType<Workflows["panel"]>;
    ok?: boolean;
    error?: string;
  };
}

async function nextRequest() {
  for (let i = 0; i < 200; i++) {
    const { request } = await post("poll", report);
    if (request) return request;
    if (!workflows.busy) break;
    await Bun.sleep(10);
  }
  throw new Error("Missing panel request: " + workflows.state.run?.message);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "workflow-test-"));
  fixture = join(dir, "input.wav");
  const presetPath = join(dir, "custom.epr");
  await writeFile(presetPath, "preset");
  recipe = {
    id: "audio",
    name: "Clean",
    source: "timeline",
    outputDir: null,
    presetPath,
    steps: [
      { type: "denoise", reduction: 10 },
      { type: "premiere", destination: "current-bin" },
    ],
  };
  bridge = new PremiereBridge({
    configPath: join(dir, "pairing.json"),
    port: 0,
    onStatus: () => {},
    onHandoff: () => {},
    workflows: {
      panel: () => workflows.panel(),
      start: (id, projectId, sequenceId, selectionFingerprint) =>
        workflows.startSaved(id, projectId, sequenceId, selectionFingerprint),
    },
  });
  restore();
  await bridge.setEnabled(true);
});

afterEach(async () => {
  bridge.close();
  await rm(dir, { recursive: true, force: true });
});

test("only saved timeline recipes are advertised and runnable over the bridge", async () => {
  workflows.save(recipe);
  workflows.save({
    ...recipe,
    id: "selected",
    name: "Selected layers",
    steps: [{ type: "combine", mode: "append", premiereScope: "selected" }],
  });
  workflows.save({ ...recipe, id: "file", name: "Files", source: "files" });
  expect(() => workflows.save({ ...recipe, id: "duplicate" })).toThrow("name");
  expect(() => workflows.save({ ...recipe, steps: [] })).toThrow("step");
  restore();
  expect(workflows.state.workflows).toHaveLength(3);
  expect((await post("poll", report)).workflows?.items).toEqual([
    { id: "selected", name: "Selected layers", selectionOnly: true },
    { id: "audio", name: "Clean" },
  ]);
  for (const invalid of [
    { id: "file" },
    { projectId: "other" },
    { sequenceId: "other" },
    { id: "unknown" },
  ]) {
    expect((await post("workflow", { ...start, ...invalid })).error).toBeTruthy();
  }
  expect(workflows.busy).toBe(false);
  workflows.delete("selected");
  workflows.delete("audio");
  restore();
  expect(workflows.panel().items).toHaveLength(0);
});

test("timeline Combine with selected scope requests a selected export", async () => {
  const selectedRecipe: Workflow = {
    ...recipe,
    id: "selected-export",
    name: "Combine selected",
    steps: [{ type: "combine", mode: "append", premiereScope: "selected" }],
  };
  workflows.save(selectedRecipe);
  await post("poll", report);
  const done = completed();
  expect(() => workflows.startSaved(selectedRecipe.id, project.id, sequence.id)).toThrow(
    "Select audio clips",
  );
  workflows.startSaved(selectedRecipe.id, project.id, sequence.id, report.selectionFingerprint);
  const request = await nextRequest();
  expect(request).toMatchObject({
    kind: "export",
    scope: "selected",
    selectionFingerprint: report.selectionFingerprint,
    projectId: project.id,
    sequenceId: sequence.id,
  });
  workflows.cancel();
  await post("result", { id: request.id });
  expect((await done).phase).toBe("cancelled");
});

test("saved workflows check the requested device before asking Premiere to render", async () => {
  const sidon = media.CLEANUP_MODELS.find((model) => model.id === "sidon-v0.1-q8_0")!;
  const status = spyOn(media, "getAudioCleanupStatus").mockReturnValue(
    Effect.succeed({
      ready: true,
      crispAsrBinaryReady: true,
      autoInstallSupported: true,
      devices: [{ id: "gpu", kind: "gpu", label: "GPU", shortLabel: "GPU", available: false }],
      defaultDevice: "auto",
      modelsDir: dir,
      models: [{ ...sidon, installed: true, filePath: join(dir, sidon.fileName) }],
    }),
  );
  const render = spyOn(bridge, "exportAudio").mockRejectedValue(new Error("Export requested"));
  try {
    await post("poll", report);
    for (const device of ["gpu", "auto"] as const) {
      workflows.save({
        ...recipe,
        steps: [{ type: "denoise", reduction: 12, modelId: sidon.id, device }],
      });
      const done = completed();
      expect((await post("workflow", start)).ok).toBe(true);
      const result = await done;
      if (device === "gpu") {
        expect(result.message).toContain("GPU");
        expect(render).not.toHaveBeenCalled();
      } else {
        expect(result.message).toBe("Export requested");
        expect(render).toHaveBeenCalledTimes(1);
      }
    }
    expect(status).toHaveBeenCalledTimes(2);
  } finally {
    render.mockRestore();
    status.mockRestore();
  }
});

test("a timeline request renders once, runs FFmpeg, publishes safely and returns the final file to the project", async () => {
  const generated = Bun.spawnSync([
    "ffmpeg",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=d=0.5",
    fixture,
  ]);
  expect(generated.exitCode).toBe(0);
  await mkdir(join(dir, "exports"));
  const original = join(dir, "exports", "Edited cut_clean.wav");
  await writeFile(original, "keep");
  workflows.save(recipe);
  await post("poll", report);
  const done = completed();
  expect(
    (await post("workflow", { ...start, filePaths: ["bad"], steps: [], presetPath: "bad" })).ok,
  ).toBe(true);
  expect((await post("workflow", start)).error).toContain("Wait");
  const request = await nextRequest();
  expect(request).toMatchObject({
    kind: "export",
    presetPath: recipe.presetPath,
    projectId: project.id,
    sequenceId: sequence.id,
  });
  expect((await post("poll", report)).request).toBeNull();
  expect(workflows.state.run?.timeline).toBeUndefined();
  await copyFile(fixture, request.outputPath);
  expect((await post("result", { id: request.id })).ok).toBe(true);
  const returned = await nextRequest();
  expect(workflows.state.run?.timeline).toEqual({ name: sequence.name, scope: "timeline" });
  const output = join(dir, "exports", "Edited cut_clean (2).wav");
  expect(returned).toMatchObject({
    projectId: project.id,
    destination: "current-bin",
    filePaths: [output],
  });
  await post("result", { id: returned.id });
  expect(await done).toMatchObject({ phase: "completed", outputs: [output] });
  expect(await readFile(original, "utf8")).toBe("keep");
  expect((await stat(output)).size).toBeGreaterThan(200);
  expect(lastScratch).toBe(dirname(request.outputPath));
  expect(await stat(lastScratch).catch(() => null)).toBeNull();
}, 15000);

test("a switched sequence or a legacy panel cannot receive a pending export", async () => {
  for (const payload of [{ ...report, sequence: { ...sequence, id: "other" } }, { project }]) {
    await post("poll", report);
    const failure = expect(
      bridge.exportAudio(
        {
          projectId: project.id,
          sequenceId: sequence.id,
          presetPath: recipe.presetPath!,
          outputPath: fixture,
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("sequence");
    expect((await post("poll", payload)).request).toBeNull();
    await failure;
  }
});

test("cancellation keeps a delivered export pending and its scratch alive until acknowledgement", async () => {
  workflows.save(recipe);
  await post("poll", report);
  const done = completed();
  workflows.startSaved(start.id, start.projectId, start.sequenceId);
  const request = await nextRequest();
  workflows.cancel();
  expect(workflows.state.run?.phase).toBe("cancelling");
  expect(workflows.busy).toBe(true);
  expect((await stat(dirname(request.outputPath))).isDirectory()).toBe(true);
  expect((await post("result", { id: request.id })).ok).toBe(true);
  expect((await done).phase).toBe("cancelled");
  expect(await stat(dirname(request.outputPath)).catch(() => null)).toBeNull();
});

test("closing the bridge with a delivered export preserves the unconfirmed host scratch", async () => {
  workflows.save(recipe);
  await post("poll", report);
  const done = completed();
  workflows.startSaved(start.id, start.projectId, start.sequenceId);
  const request = await nextRequest();
  workflows.cancel();
  bridge.close();
  const result = await done;
  expect(result.phase).toBe("cancelled");
  expect(result.warning).toContain("temporary folder was retained");
  expect((await stat(dirname(request.outputPath))).isDirectory()).toBe(true);
  await rm(dirname(request.outputPath), { recursive: true, force: true });
});

test("a failed return preserves the output for a manual import", async () => {
  await post("poll", report);
  await writeFile(fixture, "original");
  restore(async (job) => {
    const path = join(job.scratch, "done.wav");
    await writeFile(path, "processed");
    return [{ path, stem: "input", sendToPremiere: true }];
  });
  const done = completed();
  workflows.start({
    workflow: { ...recipe, source: "files" },
    filePaths: [fixture],
    projectId: project.id,
  });
  const request = await nextRequest();
  await post("result", { id: request.id, error: "Bin unavailable" });
  const output = join(dir, "input (2).wav");
  expect(await done).toMatchObject({
    phase: "failed",
    message: "Bin unavailable",
    outputs: [output],
  });
  expect(await readFile(fixture, "utf8")).toBe("original");
  expect(await readFile(output, "utf8")).toBe("processed");
  expect(await stat(lastScratch).catch(() => null)).toBeNull();
});

test("a mixed output workflow imports only the selected files under their published names", async () => {
  const model = media.WHISPER_MODELS[0]!;
  const status = spyOn(media, "getTranscribeStatus").mockReturnValue(
    Effect.succeed({
      ready: true,
      binaryReady: true,
      autoInstallSupported: true,
      managedDir: dir,
      modelsDir: dir,
      devices: [],
      defaultDevice: "auto",
      models: [{ ...model, installed: true, filePath: join(dir, model.fileName) }],
    }),
  );
  try {
    const workflow: Workflow = {
      ...recipe,
      source: "files",
      steps: [
        { type: "hdr-to-sdr", codec: "h264", format: "mp4", toneMap: "natural", quality: "high" },
        { type: "combine", mode: "append" },
        {
          type: "transcribe",
          modelId: model.id,
          format: "txt",
          language: "auto",
          captionMode: "standard",
        },
        { type: "premiere", destination: "root" },
      ],
    };
    const inputs = [join(dir, "a.mov"), join(dir, "b.mov")];
    for (const input of inputs) await writeFile(input, "original");
    await writeFile(join(dir, "a.srt"), "existing");
    await post("poll", report);
    restore(async ({ scratch }) => {
      const files = [
        { stem: "a_sdr", path: join(scratch, "a.mp4"), sendToPremiere: false },
        { stem: "b_sdr", path: join(scratch, "b.mp4"), sendToPremiere: false },
        { stem: "a", path: join(scratch, "a.txt"), sendToPremiere: false },
        { stem: "a", path: join(scratch, "a.srt"), sendToPremiere: true },
      ];
      for (const file of files) await writeFile(file.path, "rendered");
      return files;
    });
    const done = completed();
    workflows.start({ workflow, filePaths: inputs, projectId: project.id });
    const request = await nextRequest();
    const captions = join(dir, "a (2).srt");
    expect(request.filePaths).toEqual([captions]);
    await post("result", { id: request.id });
    expect(await done).toMatchObject({
      phase: "completed",
      outputs: [join(dir, "a_sdr.mp4"), join(dir, "b_sdr.mp4"), join(dir, "a.txt"), captions],
    });
    expect(await readFile(join(dir, "a.srt"), "utf8")).toBe("existing");
    expect(await readFile(captions, "utf8")).toBe("rendered");
  } finally {
    status.mockRestore();
  }
});

test("a missing WAV preset identifies the workflow needing setup without claiming an import", async () => {
  workflows.save({ ...recipe, presetPath: join(dir, "missing.epr") });
  await post("poll", report);
  const done = completed();
  workflows.startSaved(recipe.id, project.id, sequence.id);
  const result = await done;
  expect(result).toMatchObject({ phase: "failed", presetRequiredFor: recipe.id });
  expect(result.timeline).toBeUndefined();
  expect((await post("poll", report)).request).toBeNull();
});

test("an unreadable Premiere render never shows as received audio", async () => {
  restore(async () => {
    throw new Error(
      "Premiere did not render a readable WAV. Check the timeline and export preset.",
    );
  });
  await post("poll", report);
  const done = completed();
  workflows.start({ ...start, workflow: recipe, filePaths: [] });
  const request = await nextRequest();
  await writeFile(request.outputPath, "");
  await post("result", { id: request.id });
  const result = await done;
  expect(result).toMatchObject({ phase: "failed", presetRequiredFor: recipe.id });
  expect(result.timeline).toBeUndefined();
});

test("a preset rejected by Premiere lets the editor choose a replacement", async () => {
  await post("poll", report);
  const done = completed();
  workflows.start({ ...start, workflow: recipe, filePaths: [] });
  const request = await nextRequest();
  await post("result", { id: request.id, error: "Choose a Waveform Audio preset in PostKit." });
  const result = await done;
  expect(result).toMatchObject({ phase: "failed", presetRequiredFor: recipe.id });
  expect(result.timeline).toBeUndefined();
});

test("WAV preset discovery recognizes Windows and macOS layouts", async () => {
  expect(await findWavPreset(dir)).toBeNull();
  for (const base of [
    "Adobe Premiere Pro 2026",
    "Adobe Premiere 2026/Adobe Premiere 2026.app/Contents",
  ]) {
    const folder = join(dir, base, "MediaIO/systempresets/3F3F3F3F_57415645");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "Other.epr"), "");
    const preset = join(folder, "Waveform Audio 48kHz 16-bit.epr");
    await writeFile(preset, "");
    expect(await findWavPreset(dir)).toBe(preset);
    await rm(folder, { recursive: true });
  }
});

test("trims outputDir and presetPath before validating and saving", () => {
  const saved = workflows.save({
    ...recipe,
    outputDir: `  ${dir}  `,
    presetPath: `  ${recipe.presetPath}  `,
  });
  expect(saved[0]).toMatchObject({
    outputDir: dir,
    presetPath: recipe.presetPath,
  });

  const cleared = workflows.save({
    ...recipe,
    id: "blank-paths",
    name: "Blank paths",
    outputDir: "   ",
    presetPath: "   ",
  });
  expect(cleared[0]).toMatchObject({
    outputDir: null,
    presetPath: null,
  });
});

test("a failed status subscriber cannot block workflow startup or completion", async () => {
  await writeFile(fixture, "original");
  const { promise: publishCalled, resolve: markPublished } = Promise.withResolvers<void>();
  const throwingWorkflows = new Workflows({
    config: join(dir, "workflows.json"),
    defaultOutput: join(dir, "exports"),
    premiere: bridge,
    updating: () => false,
    render: async (job) => {
      const path = join(job.scratch, "done.wav");
      await writeFile(path, "processed");
      return [{ path, stem: "input", sendToPremiere: false }];
    },
    publish(run) {
      if (run.phase === "completed") markPublished();
      throw new Error("Subscriber failed");
    },
  });
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    throwingWorkflows.start({
      workflow: { ...recipe, source: "files", steps: [{ type: "denoise", reduction: 10 }] },
      filePaths: [fixture],
    });
    await publishCalled;
    await throwingWorkflows.stop();
    expect(logged).toHaveBeenCalledTimes(2);
  } finally {
    logged.mockRestore();
  }
  expect(throwingWorkflows.busy).toBe(false);
  expect(throwingWorkflows.state.run?.phase).toBe("completed");
});

test("panel 1.2.0 gets the required upgrade for selected clips but can still run a full mix", async () => {
  const selected = {
    ...recipe,
    steps: [{ type: "combine", mode: "append", premiereScope: "selected" }],
  } as Workflow;
  workflows.save(selected);
  const legacy = { project, sequence, supportsWorkflows: true, pluginVersion: "1.2.0" };
  await post("poll", legacy);
  expect((await post("workflow", start)).error).toContain("v1.2.1");
  expect(() => workflows.startSaved(selected.id, project.id, sequence.id, "selection-A")).toThrow(
    "Update the Premiere panel",
  );
  expect(workflows.busy).toBe(false);

  workflows.save(recipe);
  const done = completed();
  expect((await post("workflow", start)).ok).toBe(true);
  workflows.cancel();
  expect((await done).phase).toBe("cancelled");
});

test("a delivered clone cleanup warning survives cancellation", async () => {
  workflows.save(recipe);
  await post("poll", report);
  const done = completed();
  workflows.startSaved(start.id, start.projectId, start.sequenceId);
  const request = await nextRequest();
  workflows.cancel();
  await post("result", { id: request.id, warning: "Check temporary sequence." });
  expect((await done).warning).toBe("Check temporary sequence.");
});
