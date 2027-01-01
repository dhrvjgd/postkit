<script lang="ts">
  import {
    Add01Icon,
    AlertCircleIcon,
    ArrowDown01Icon,
    ArrowUpRight01Icon,
    Cancel01Icon,
    CheckmarkCircle02Icon,
    Delete02Icon,
    Download01Icon,
    FileAudioIcon,
    Film01Icon,
    Folder01Icon,
    PlayIcon,
    SaveIcon,
    TimelineIcon,
    Upload01Icon,
  } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import {
    type AudioCleanupStatus,
    type MediaInfo,
    PREMIERE_SELECTION_UPDATE,
    type ProbeFileResult,
    stepAvailability,
    stepIssue,
    stepLabels,
    type StepType,
    type ToolchainStatus,
    type TranscribeStatus,
    type VocalSeparatorStatus,
    type Workflow,
    workflowInputIssue,
    workflowIssue,
    workflowOutputs,
    type WorkflowRun,
    workflowSetupIssue,
    type WorkflowStep,
  } from "@postkit/media/rpc";
  import { onMount, tick } from "svelte";
  import { toast } from "svelte-sonner";

  import Hint from "#lib/components/Hint.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { formatDuration, normalizePathKey } from "#lib/format.js";
  import { premiere } from "#lib/premiere.svelte.js";
  import { desktopRpc, isDesktopRuntime, onRpcMessage } from "#lib/rpc.js";
  import { cn } from "#lib/utils.js";

  import OrderedList from "./OrderedList.svelte";
  import { library, newWorkflow, stepSummary } from "./steps.js";
  import StepSettings from "./StepSettings.svelte";

  type Setup = "audio-cleanup" | "transcribe" | "vocal-separator" | "premiere" | "fusealign";
  let {
    toolchain,
    toolchainReady,
    isUpdating,
    cleanup,
    transcribe,
    separator,
    onInstallToolchain,
    onActiveJobChange,
    onSetup,
  }: {
    toolchain?: ToolchainStatus | null;
    toolchainReady: boolean;
    isUpdating: boolean;
    cleanup?: AudioCleanupStatus | null;
    transcribe?: TranscribeStatus | null;
    separator?: VocalSeparatorStatus | null;
    onInstallToolchain?: () => Promise<void>;
    onActiveJobChange: (running: boolean) => void;
    onSetup: (tool: Setup) => void;
  } = $props();

  let saved = $state.raw<Workflow[]>([]);
  let recipe = $state<Workflow>(newWorkflow());
  let original = $state("");
  let files = $state<MediaInfo[]>([]);
  let expanded = $state.raw<WorkflowStep | null>(null);
  let adding = $state(true);
  let pending = $state(false);
  let runPanel = $state<HTMLElement>();
  let run = $state.raw<WorkflowRun | null>(null);
  let confirm = $state.raw<{
    title: string;
    description: string;
    action: string;
    accept: () => void;
  } | null>(null);

  const timeline = $derived(recipe.source === "timeline");
  const showPremiere = $derived(import.meta.env.DEV || premiere.status.connected);
  const running = $derived(
    run?.phase === "running" || run?.phase === "cancelling" || run?.phase === "importing",
  );
  const locked = $derived(running || pending || isUpdating);
  const current = $derived(saved.find((w) => w.id === recipe.id));
  const dirty = $derived(Boolean(original) && JSON.stringify(recipe) !== original);
  const issue = $derived(workflowIssue(recipe));
  const selectedScope = $derived(
    timeline &&
      recipe.steps.some(
        (step) => step.type === "combine" && (step.premiereScope ?? "selected") === "selected",
      ),
  );
  const inputIssue = $derived(
    timeline
      ? selectedScope && !premiere.status.selectionFingerprint
        ? "Select audible timeline clips and wait for the Premiere panel to refresh."
        : null
      : workflowInputIssue(recipe, files),
  );
  const stepTypes = Object.keys(library) as StepType[];
  const stepOptions = $derived(
    stepTypes.map((type) => ({
      type,
      reason: stepAvailability(type, recipe, files),
    })),
  );
  const output = $derived(
    recipe.outputDir || (timeline ? "Downloads / PostKit" : "Next to the first file"),
  );
  const resultLabel = $derived.by(() => {
    const outputs = workflowOutputs(recipe, files.length);
    const formats = outputs.map(({ count, format }) =>
      count > 1 ? `${count} × ${format.toUpperCase()}` : format.toUpperCase(),
    );
    const savedFormats = formats.join(" + ");
    const imports = outputs.filter((output) => output.sendToPremiere);
    if (!imports.length || imports.length === outputs.length) return savedFormats;
    const sentFormats = imports.map(({ format }) => format.toUpperCase()).join(" + ");
    return `${savedFormats} · Premiere gets ${sentFormats} only`;
  });

  const setup = $derived.by(() => {
    if (timeline || recipe.steps.some((step) => step.type === "premiere")) {
      const status = premiere.status;
      const message = !status.connected
        ? "Connect the PostKit panel in Premiere Pro."
        : selectedScope && !status.supportsSelectionFingerprint
          ? PREMIERE_SELECTION_UPDATE
          : timeline && !status.supportsWorkflows
            ? "Update the Premiere plugin to v1.2.0 or later."
            : !status.project
              ? "Open a project in Premiere Pro."
              : timeline && !status.sequence
                ? "Open a sequence in Premiere Pro."
                : null;
      if (message) return { message, link: "Settings", open: () => onSetup("premiere") };
    }
    const problem = workflowSetupIssue(recipe, {
      cleanup,
      transcribe,
      separator,
      hardwareEncoders: toolchain?.ready ? toolchain.hardwareEncoders : undefined,
    });
    if (!problem) return null;
    if ("stepIndex" in problem) {
      const index = problem.stepIndex;
      return {
        message: problem.message,
        link: "Edit step",
        open: async () => {
          expanded = recipe.steps[index];
          await tick();
          document.getElementById(`workflow-step-${index}`)?.scrollIntoView({ block: "center" });
        },
      };
    }
    const links = {
      "audio-cleanup": "Audio Cleanup",
      transcribe: "Transcribe",
      fusealign: "Transcribe",
      "vocal-separator": "Stem Separator",
    };
    return {
      message: problem.message,
      link: links[problem.tool],
      open: () => onSetup(problem.tool),
    };
  });

  $effect(() => onActiveJobChange(running));

  // Connection status can arrive after the editor mounts. Only follow it for a
  // pristine draft. Never silently change a saved workflow or an editor's choice.
  $effect(() => {
    if (locked || current || dirty || files.length || timeline === showPremiere) return;
    recipe.source = showPremiere ? "timeline" : "files";
    original = JSON.stringify(recipe);
  });

  function showError(error: unknown) {
    toast.error(
      (error instanceof Error ? error.message : String(error)).replace(
        /^Error invoking remote method .*?: Error: /,
        "",
      ),
    );
  }

  async function perform(action: () => Promise<void>) {
    if (locked) return;
    pending = true;
    try {
      await action();
    } catch (error) {
      showError(error);
    } finally {
      pending = false;
    }
  }

  function load(workflow: Workflow) {
    recipe = structuredClone(workflow);
    original = JSON.stringify(recipe);
    expanded = null;
    adding = !recipe.steps.length;
  }

  function switchTo(workflow: Workflow) {
    if (locked || workflow.id === recipe.id) return;
    if (!dirty) return load(workflow);
    confirm = {
      title: "Discard unsaved changes?",
      description: "Save your changes first if you want to keep them.",
      action: "Discard changes",
      accept: () => load(workflow),
    };
  }

  function save() {
    void perform(async () => {
      saved = await desktopRpc.saveWorkflow($state.snapshot(recipe));
      load(saved[0]);
      toast.success(timeline ? "Saved for the Premiere panel" : "Workflow saved");
    });
  }

  function remove() {
    if (!current) return;
    confirm = {
      title: `Delete “${current.name}”?`,
      action: "Delete workflow",
      description: "This removes the saved steps. Source files and exported results stay on disk.",
      accept: () =>
        void perform(async () => {
          saved = await desktopRpc.deleteWorkflow({ id: recipe.id });
          load(saved[0] ?? newWorkflow());
        }),
    };
  }

  function add(type: string, at?: number) {
    const key = stepTypes.find((candidate) => candidate === type);
    if (!key || locked || stepAvailability(key, recipe, files)) return;
    const step = { ...library[key].initial };
    if (step.type === "denoise") {
      const installed = cleanup?.models.find((m) => m.installed);
      if (installed) {
        step.modelId = installed.id;
        step.device = installed.cpuOnly ? "cpu" : "auto";
        if (installed.id === "deepfilternet3") step.attenuationDb = 100;
      }
    }
    if (step.type === "transcribe") {
      step.modelId = transcribe?.models.find((m) => m.installed)?.id ?? step.modelId;
      step.formats = [...(step.formats ?? [step.format])];
    }
    if (step.type === "isolate")
      step.modelId = separator?.models.find((m) => m.installed)?.id ?? step.modelId;
    let index = at ?? recipe.steps.length;
    if (key === "hdr-to-sdr") {
      index = 0;
    } else if (key === "premiere") {
      index = recipe.steps.length;
    } else {
      const terminal = recipe.steps.findIndex((s) =>
        ["transcribe", "export-audio", "premiere"].includes(s.type),
      );
      if (terminal >= 0) index = Math.min(index, terminal);
      if (recipe.steps[0]?.type === "hdr-to-sdr") index = Math.max(index, 1);
    }
    recipe.steps.splice(index, 0, step);
    expanded = recipe.steps[index];
    adding = false;
  }

  function append(results: ProbeFileResult[]) {
    const existing = new Set(files.map((f) => normalizePathKey(f.filePath)));
    const media: MediaInfo[] = [];
    const skipped: string[] = [];
    for (const result of results) {
      if (result.ok) {
        const key = normalizePathKey(result.media.filePath);
        if (existing.has(key)) continue;
        existing.add(key);
        media.push(result.media);
      } else {
        skipped.push(`${result.fileName} (${result.message})`);
      }
    }
    if (media.length) {
      recipe.source = "files";
      files.push(...media);
    }
    if (skipped.length > 0) {
      toast.warning(
        `Skipped: ${skipped.slice(0, 3).join(", ")}${skipped.length > 3 ? ` +${skipped.length - 3} more` : ""}`,
      );
    }
    return media.length;
  }

  export async function enqueuePaths(filePaths: string[]) {
    if (locked) {
      toast.info("Wait for the current operation before adding files.");
      return 0;
    }
    let count = 0;
    await perform(async () => {
      count = append(await desktopRpc.probeMediaFiles({ filePaths }));
    });
    return count;
  }

  function chooseFiles() {
    void perform(async () => {
      append(await desktopRpc.pickMediaFiles());
    });
  }

  function start() {
    if (setup || issue || inputIssue || !toolchainReady) return;
    void perform(async () => {
      expanded = null;
      adding = false;
      await desktopRpc.startWorkflow({
        workflow: $state.snapshot(recipe),
        filePaths: timeline ? [] : files.map((file) => file.filePath),
        projectId: premiere.status.project?.id,
        sequenceId: timeline ? premiere.status.sequence?.id : undefined,
        selectionFingerprint: timeline ? premiere.status.selectionFingerprint : undefined,
      });
    });
  }

  function fileName(path: string) {
    return path.split(/[\\/]/).pop() ?? path;
  }

  onMount(() => {
    if (!isDesktopRuntime) return;
    const unsubscribe = onRpcMessage("workflowRun", (next) => {
      const started = run?.id !== next.id;
      run = next;
      if (started) void tick().then(() => runPanel?.scrollIntoView({ block: "nearest" }));
      if (next.phase === "completed") toast.success(`${next.name} complete`);
      if (next.phase === "cancelled") toast.info(`${next.name} cancelled`);
      if (next.phase === "failed") toast.error(next.message);
    });
    void perform(async () => {
      const state = await desktopRpc.getWorkflows();
      saved = state.workflows;
      run ??= state.run;
      load(saved[0] ?? newWorkflow());
    });
    return unsubscribe;
  });
</script>

<div class="flex min-w-0 flex-col gap-4 text-xs">
  <header class="flex items-center justify-between gap-2">
    <h1 class="mr-auto text-base font-semibold tracking-tight">Workflows</h1>
    {#if saved.length}
      <Select.Root
        type="single"
        disabled={locked}
        value={current?.id ?? ""}
        onValueChange={(id) => {
          const item = saved.find((w) => w.id === id);
          if (item) switchTo(item);
        }}
      >
        <Select.Trigger size="sm" class="max-w-44 text-xs">Saved ({saved.length})</Select.Trigger>
        <Select.Content align="end">
          {#each saved as item (item.id)}
            <Select.Item value={item.id} label={item.name} class="text-xs">
              <span class="max-w-52 truncate">{item.name}</span>
              {#if item.source === "timeline"}<HugeiconsIcon icon={TimelineIcon} size={13} />{/if}
            </Select.Item>
          {/each}
        </Select.Content>
      </Select.Root>
    {/if}
    <Button size="sm" variant="outline" disabled={locked} onclick={() => switchTo(newWorkflow())}>
      <HugeiconsIcon icon={Add01Icon} size={14} /> New
    </Button>
  </header>

  {#if isDesktopRuntime && !toolchainReady}
    <div
      class="border-border bg-card/50 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed px-4 py-3 text-xs"
    >
      <div class="min-w-0 flex-1 space-y-0.5">
        <p class="text-foreground font-medium">FFmpeg setup required</p>
        <p class="text-muted-foreground">
          Set up FFmpeg and FFprobe before running workflows or adding local files.
        </p>
      </div>
      {#if onInstallToolchain}
        <Button size="sm" disabled={isUpdating} onclick={() => void onInstallToolchain()}>
          <HugeiconsIcon icon={Download01Icon} size={14} />
          Setup FFmpeg
        </Button>
      {/if}
    </div>
  {/if}

  {#if run}
    <section
      class="bg-card flex flex-col gap-2 rounded-xl border p-3"
      aria-label="Workflow run"
      bind:this={runPanel}
    >
      <div class="flex items-center gap-2">
        {#if run.phase === "completed"}<HugeiconsIcon
            icon={CheckmarkCircle02Icon}
            size={15}
            class="text-emerald-500"
          />
        {:else if run.phase === "failed"}<HugeiconsIcon
            icon={AlertCircleIcon}
            size={15}
            class="text-destructive"
          />{/if}
        <span class="min-w-0 flex-1 truncate font-medium">{run.name}</span>
        {#if run.step > 0}
          <span class="text-muted-foreground tabular-nums">Step {run.step} of {run.total}</span>
        {/if}
        {#if running}
          {#if run.phase !== "importing"}
            <Button
              size="xs"
              variant="outline"
              disabled={run.phase === "cancelling"}
              onclick={() => run && desktopRpc.cancelWorkflow({ id: run.id }).catch(showError)}
              >Cancel</Button
            >
          {/if}
        {:else}
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Dismiss run"
            onclick={() => (run = null)}
          >
            <HugeiconsIcon icon={Cancel01Icon} size={14} />
          </Button>
        {/if}
      </div>
      {#if run.timeline}
        <div class="flex items-center gap-2 border-t pt-2" aria-label="Received from Premiere">
          <HugeiconsIcon icon={TimelineIcon} size={16} />
          <span class="min-w-0 flex-1 truncate font-medium">{run.timeline.name}</span>
          <span class="text-muted-foreground">
            {run.timeline.scope === "selected" ? "Selected clips" : "Full mix"}
          </span>
        </div>
      {/if}
      <p
        role="status"
        class={cn(
          "wrap-anywhere",
          run.phase === "failed" ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {run.message}
      </p>
      {#if run.warning}
        <p role="alert" class="wrap-anywhere text-amber-600 dark:text-amber-400">{run.warning}</p>
      {/if}
      {#if running}
        <div class="bg-muted h-1.5 overflow-hidden rounded-full">
          <div
            class={["bg-primary h-full rounded-full", !run.step && "animate-pulse"]}
            style:width={run.step ? `${((run.step - 1) * 100 + run.percent) / run.total}%` : "30%"}
          ></div>
        </div>
      {/if}
      {#if run.outputs.length}
        <div class="flex max-h-36 flex-col overflow-y-auto border-t pt-1">
          {#each run.outputs as path (path)}
            <div class="flex min-w-0 items-center gap-2">
              <Hint text={path} contentClass="break-all">
                {#snippet children(props)}
                  <button
                    {...props}
                    type="button"
                    class="min-w-0 flex-1 cursor-pointer truncate text-left hover:underline"
                    onclick={() => desktopRpc.openFile({ filePath: path }).catch(showError)}
                  >
                    {fileName(path)}
                  </button>
                {/snippet}
              </Hint>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Show ${fileName(path)} in folder`}
                onclick={() => desktopRpc.revealFile({ filePath: path }).catch(showError)}
              >
                <HugeiconsIcon icon={Folder01Icon} size={14} />
              </Button>
            </div>
          {/each}
        </div>
      {/if}
    </section>
  {/if}

  <div class="flex items-center gap-2">
    <Input
      class="min-w-0 flex-1 text-sm font-medium"
      aria-label="Workflow name"
      maxlength={80}
      placeholder="Workflow name"
      bind:value={recipe.name}
      disabled={locked}
    />
    {#if current}
      <Hint text="Delete workflow">
        {#snippet children(props)}
          <Button
            {...props}
            variant="ghost"
            size="icon-sm"
            class="text-muted-foreground hover:text-destructive"
            disabled={locked}
            aria-label="Delete workflow"
            onclick={remove}
          >
            <HugeiconsIcon icon={Delete02Icon} size={14} />
          </Button>
        {/snippet}
      </Hint>
    {/if}
    <Button
      size="sm"
      variant="outline"
      disabled={locked || !!issue || (!!current && !dirty)}
      onclick={save}
    >
      <HugeiconsIcon icon={SaveIcon} size={14} />
      {current && !dirty ? "Saved" : "Save"}
    </Button>
  </div>

  <section class="flex flex-col gap-2.5" aria-label="Workflow source">
    <div class="flex flex-wrap items-center justify-between gap-1">
      <h2 class="font-medium">{!showPremiere && !timeline ? "Local files" : "Input"}</h2>
      {#if showPremiere}
        <div class="bg-muted inline-flex rounded-lg p-0.5">
          {#each ["files", "timeline"] as source}
            <button
              class={cn(
                "flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 font-medium transition-colors disabled:cursor-default",
                recipe.source === source
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
              aria-pressed={recipe.source === source}
              disabled={locked}
              onclick={() => (recipe.source = source === "files" ? "files" : "timeline")}
            >
              <HugeiconsIcon icon={source === "files" ? Folder01Icon : TimelineIcon} size={14} />
              {source === "files" ? "Local files" : "Premiere"}
            </button>
          {/each}
        </div>
      {:else if timeline}
        <Button
          variant="outline"
          size="xs"
          disabled={locked}
          onclick={() => (recipe.source = "files")}
        >
          Use local files
        </Button>
      {/if}
    </div>
    {#if timeline}
      {#if showPremiere && (recipe.presetPath || run?.presetRequiredFor === recipe.id)}
        <div class="flex items-center gap-2">
          <Hint text={recipe.presetPath} contentClass="break-all" stripTriggerAttrs>
            {#snippet children(props)}
              <span {...props} class="text-muted-foreground min-w-0 flex-1 truncate">
                {recipe.presetPath ? fileName(recipe.presetPath) : "WAV preset not found"}
              </span>
            {/snippet}
          </Hint>
          {#if recipe.presetPath}
            <Button
              variant="ghost"
              size="xs"
              disabled={locked}
              onclick={() => (recipe.presetPath = null)}>Reset</Button
            >
          {/if}
          <Button
            variant="outline"
            size="xs"
            disabled={locked}
            onclick={() =>
              perform(async () => {
                recipe.presetPath = (await desktopRpc.pickWavPreset()) ?? recipe.presetPath;
              })}>Choose preset</Button
          >
        </div>
      {/if}
    {:else if files.length}
      <div class="bg-card rounded-xl border px-2 pt-1 pb-2">
        <div class="max-h-44 overflow-y-auto">
          <OrderedList
            items={files}
            label="Input files"
            itemLabel={(file) => file.fileName}
            disabled={locked}
            compact
            onChange={(next) => (files = next)}
          >
            {#snippet children(file, index)}
              <div class="flex items-center gap-2">
                <span class="text-muted-foreground tabular-nums">{index + 1}</span>
                <HugeiconsIcon
                  icon={file.mediaKind === "audio" ? FileAudioIcon : Film01Icon}
                  size={14}
                />
                <Hint text={file.filePath} contentClass="break-all" stripTriggerAttrs>
                  {#snippet children(props)}
                    <span {...props} class="min-w-0 flex-1 truncate">{file.fileName}</span>
                  {/snippet}
                </Hint>
                <span class="text-muted-foreground tabular-nums"
                  >{formatDuration(file.durationSeconds)}</span
                >
              </div>
            {/snippet}
          </OrderedList>
        </div>
        <div class="mt-1 flex items-center justify-between border-t pt-2">
          <Button variant="ghost" size="xs" disabled={locked} onclick={() => (files = [])}
            >Clear files</Button
          >
          <Button variant="outline" size="xs" disabled={locked} onclick={chooseFiles}>
            <HugeiconsIcon icon={Add01Icon} size={12} /> Add files
          </Button>
        </div>
      </div>
    {:else}
      <button
        disabled={locked || !toolchainReady}
        onclick={chooseFiles}
        class="text-muted-foreground bg-card/40 hover:bg-card hover:text-foreground flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed py-5 transition-colors disabled:cursor-default"
      >
        <HugeiconsIcon icon={Upload01Icon} size={20} />
        <span
          >Drop audio or video here or <span class="text-foreground font-medium">choose files</span
          ></span
        >
      </button>
    {/if}
  </section>

  <section aria-label="Workflow steps" class="flex flex-col gap-2">
    <div class="flex items-center justify-between gap-2">
      <h2 class="font-medium">
        Steps <span class="text-muted-foreground ml-1 tabular-nums">{recipe.steps.length}</span>
      </h2>
      {#if recipe.steps.length > 1}<p class="text-muted-foreground text-[11px]">
          Drag to reorder
        </p>{/if}
    </div>
    {#if recipe.steps.length || adding}
      <OrderedList
        items={recipe.steps}
        label="Steps"
        itemLabel={(step) => stepLabels[step.type]}
        disabled={locked}
        onChange={(next) => (recipe.steps = next)}
        onInsert={add}
      >
        {#snippet children(step, index)}
          {const warning = $derived(stepIssue(step, index, recipe, files))}
          <button
            class={cn(
              "group flex h-7 w-full cursor-pointer items-center gap-2 text-left disabled:cursor-default",
              warning && "opacity-70",
            )}
            disabled={locked}
            id={`workflow-step-${index}`}
            aria-expanded={expanded === step}
            onclick={() => (expanded = expanded === step ? null : step)}
          >
            <span class="text-muted-foreground text-[11px] tabular-nums"
              >{String(index + 1).padStart(2, "0")}</span
            >
            <HugeiconsIcon icon={library[step.type].icon} size={15} class="shrink-0" />
            <span class="shrink-0 font-medium">{stepLabels[step.type]}</span>
            <span
              class={cn(
                "min-w-0 flex-1 truncate text-right",
                warning ? "text-amber-500" : "text-muted-foreground",
              )}>{warning ?? stepSummary(step, recipe.source)}</span
            >
            <HugeiconsIcon
              icon={ArrowDown01Icon}
              size={14}
              class={cn(
                "text-muted-foreground group-hover:text-foreground shrink-0",
                expanded === step && "rotate-180",
              )}
            />
          </button>
          {#if expanded === step && !locked}
            <StepSettings
              {step}
              source={recipe.source}
              {toolchain}
              {cleanup}
              {transcribe}
              {separator}
              change={(patch) => Object.assign(step, patch)}
            />
          {/if}
        {/snippet}
      </OrderedList>
    {/if}
    <Button
      class="w-full border-dashed text-xs"
      variant="outline"
      disabled={locked}
      aria-expanded={adding}
      onclick={() => (adding = !adding)}
    >
      <HugeiconsIcon icon={Add01Icon} altIcon={Cancel01Icon} showAlt={adding} size={14} />
      {adding ? "Close step list" : "Add step"}
    </Button>
    {#if adding && !locked}
      <div class="bg-card grid grid-cols-2 gap-1 rounded-xl border p-1.5">
        {#each stepOptions as { type, reason } (type)}
          <button
            class={cn(
              "flex items-start gap-2 rounded-lg p-2 text-left transition-colors",
              reason
                ? "cursor-not-allowed opacity-45"
                : "hover:bg-secondary cursor-pointer active:cursor-grabbing",
            )}
            disabled={Boolean(reason)}
            draggable={!reason}
            ondragstart={(e) => {
              if (reason || !e.dataTransfer) return;
              e.dataTransfer.setData("application/x-postkit-step", type);
              e.dataTransfer.effectAllowed = "copy";
            }}
            onclick={() => add(type)}
          >
            <HugeiconsIcon icon={library[type].icon} size={15} class="mt-0.5 shrink-0" />
            <span class="min-w-0">
              <span class="block font-medium">{stepLabels[type]}</span>
              <span class="text-muted-foreground block text-[11px]"
                >{reason ?? library[type].hint}</span
              >
            </span>
          </button>
        {/each}
      </div>
    {/if}
  </section>

  <section class="flex flex-col gap-3 border-t pt-3">
    <div class="flex items-center gap-2">
      <HugeiconsIcon icon={Folder01Icon} class="text-muted-foreground shrink-0" size={16} />
      <div class="min-w-0 flex-1">
        <h2 class="font-medium">
          Output {#if resultLabel}<span class="text-muted-foreground ml-1 font-normal"
              >{resultLabel}</span
            >{/if}
        </h2>
        <Hint text={output} contentClass="break-all" stripTriggerAttrs>
          {#snippet children(props)}
            <p {...props} class="text-muted-foreground truncate">{output}</p>
          {/snippet}
        </Hint>
      </div>
      {#if recipe.outputDir}<Button
          variant="ghost"
          size="xs"
          disabled={locked}
          onclick={() => (recipe.outputDir = null)}>Reset</Button
        >{/if}
      <Button
        variant="outline"
        size="xs"
        disabled={locked}
        onclick={() =>
          perform(async () => {
            recipe.outputDir =
              (await desktopRpc.pickOutputFolder({
                startingFolder: recipe.outputDir ?? undefined,
              })) ?? recipe.outputDir;
          })}>Change folder</Button
      >
    </div>
    {#if !running && recipe.steps.length && (issue || setup || ((timeline || files.length) && inputIssue))}
      <div class="bg-muted text-muted-foreground flex items-center gap-2 rounded-lg px-3 py-2">
        <HugeiconsIcon icon={AlertCircleIcon} size={15} class="shrink-0" />
        <span class="min-w-0 flex-1 wrap-anywhere">{issue || setup?.message || inputIssue}</span>
        {#if !issue && setup}
          <Button variant="link" size="xs" onclick={setup.open}
            >{setup.link}<HugeiconsIcon icon={ArrowUpRight01Icon} size={12} /></Button
          >
        {/if}
      </div>
    {/if}
    <Button
      class="w-full"
      disabled={locked || !!issue || !!inputIssue || !!setup || !toolchainReady}
      onclick={start}
    >
      <HugeiconsIcon icon={PlayIcon} size={15} />
      {running ? "Running workflow…" : "Run workflow"}
    </Button>
  </section>
</div>

<Dialog.Root
  open={!!confirm}
  onOpenChange={(open) => {
    if (!open) confirm = null;
  }}
>
  <Dialog.Content class="max-w-sm">
    <Dialog.Header>
      <Dialog.Title>{confirm?.title}</Dialog.Title>
      <Dialog.Description>{confirm?.description}</Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="outline" size="sm" onclick={() => (confirm = null)}>Cancel</Button>
      <Button
        variant="destructive"
        size="sm"
        onclick={() => {
          confirm?.accept();
          confirm = null;
        }}>{confirm?.action}</Button
      >
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
