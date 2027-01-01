<script lang="ts">
  import {
    Add01Icon,
    AlertCircleIcon,
    Cancel01Icon,
    CheckmarkCircle02Icon,
    Delete02Icon,
    Download01Icon,
    FileAudioIcon,
    Folder01Icon,
    KeyframesMultipleRemoveIcon,
    PlayIcon,
    SpeachToTextIcon,
    Video01Icon,
  } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import { DOWNLOAD_CANCELLED_MESSAGE } from "@postkit/media/rpc";
  import type {
    AudioOutputFormat,
    InstallProgress,
    MediaInfo,
    PremiereProject,
    ProbeFileResult,
    SeparateProgress,
    SeparateResult,
    SeparationDeviceId,
    SeparationMode,
    SeparationModelId,
    SeparationStemId,
    ToolchainStatus,
    ToolId,
    VocalSeparatorStatus,
  } from "@postkit/media/rpc";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";

  import Hint from "#lib/components/Hint.svelte";
  import ModelSelectItem from "#lib/components/ModelSelectItem.svelte";
  import PremiereButton from "#lib/components/PremiereButton.svelte";
  import { Attachment } from "#lib/components/ui/attachment/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import {
    dirNameOf,
    formatBytes,
    formatDuration,
    formatModelLabel,
    normalizePathKey,
  } from "#lib/format.js";
  import { loadPreferences, savePreferences } from "#lib/preferences.js";
  import { autoSendToPremiere } from "#lib/premiere.svelte.js";
  import { desktopRpc, isDesktopRuntime, onRpcMessage } from "#lib/rpc.js";

  import { type BatchItem, createBatchQueue } from "./batch-queue.js";

  interface QueueItem extends BatchItem<SeparateProgress, SeparateResult> {
    media: MediaInfo;
  }

  interface Props {
    toolchain: ToolchainStatus | null;
    toolchainReady: boolean;
    isUpdating: boolean;
    onInstallToolchain: () => Promise<void>;
    onActiveJobChange: (running: boolean) => void;
    onBusyChange?: (busy: boolean) => void;
    onHandoff: (tool: ToolId, filePaths: string[], project?: PremiereProject) => void;
  }

  let {
    toolchain,
    toolchainReady,
    isUpdating,
    onInstallToolchain,
    onActiveJobChange,
    onBusyChange,
    onHandoff,
  }: Props = $props();

  const STEM_LABELS: Record<SeparationStemId, string> = {
    vocals: "Vocals",
    instrumental: "Instrumental",
    drums: "Drums",
    bass: "Bass",
    guitar: "Guitar",
    piano: "Piano",
    other: "Other",
  };

  const TWO_STEM_OPTIONS: readonly { mode: SeparationMode; label: string }[] = [
    { mode: "vocals", label: "Vocals" },
    { mode: "instrumental", label: "Instrumental" },
    { mode: "both", label: "Vocals + Instrumental" },
  ];

  const VALID_MODEL_IDS = new Set<SeparationModelId>([
    "bs-roformer-anvuew",
    "melband-roformer-deux",
    "bs-roformer-sw-6stem",
  ]);

  const AUDIO_FORMAT_LABELS: Record<AudioOutputFormat, string> = {
    wav: "WAV (Lossless)",
    flac: "FLAC (Lossless, smaller)",
    mp3: "MP3 (Smallest)",
  };

  const PREFS_KEY = "postkit:prefs:vocal-separator";

  interface SeparatorPrefs {
    [key: string]: unknown;
    selectedModelId: SeparationModelId;
    selectedDevice: SeparationDeviceId;
    selectedStems: SeparationStemId[];
    outputFormat: AudioOutputFormat;
    remuxVideoMode: "none" | "instrumental" | "dual";
    outputDir: string | null;
  }

  const savedPrefs = loadPreferences<SeparatorPrefs>(PREFS_KEY, {
    selectedModelId: "bs-roformer-anvuew",
    selectedDevice: "auto",
    selectedStems: ["vocals", "instrumental"],
    outputFormat: "wav",
    remuxVideoMode: "none",
    outputDir: null,
  });

  const initialStems = Array.isArray(savedPrefs.selectedStems)
    ? savedPrefs.selectedStems.filter((s): s is SeparationStemId => s in STEM_LABELS)
    : [];

  let status = $state<VocalSeparatorStatus | null>(null);
  let setupProgress = $state<InstallProgress | null>(null);
  let downloading = $state(false);
  let cancellingDownload = $state(false);
  let settingUpBinary = $state(false);
  let deleting = $state(false);
  let deleteConfirmDialogOpen = $state(false);

  let selectedModelId = $state<SeparationModelId>(
    VALID_MODEL_IDS.has(savedPrefs.selectedModelId)
      ? savedPrefs.selectedModelId
      : "bs-roformer-anvuew",
  );
  const VALID_DEVICE_IDS = new Set<SeparationDeviceId>(["auto", "gpu", "cpu"]);
  let selectedDevice = $state<SeparationDeviceId>(
    VALID_DEVICE_IDS.has(savedPrefs.selectedDevice) ? savedPrefs.selectedDevice : "auto",
  );
  let selectedStems = $state<SeparationStemId[]>(
    initialStems.length > 0 ? initialStems : ["vocals", "instrumental"],
  );
  let outputFormat = $state<AudioOutputFormat>(
    savedPrefs.outputFormat in AUDIO_FORMAT_LABELS ? savedPrefs.outputFormat : "wav",
  );
  let remuxVideoMode = $state<"none" | "instrumental" | "dual">(
    savedPrefs.remuxVideoMode === "instrumental" || savedPrefs.remuxVideoMode === "dual"
      ? savedPrefs.remuxVideoMode
      : "none",
  );
  let outputDir = $state<string | null>(
    typeof savedPrefs.outputDir === "string" && savedPrefs.outputDir.trim()
      ? savedPrefs.outputDir
      : null,
  );
  let outputDirIsCustom = $state(
    typeof savedPrefs.outputDir === "string" && Boolean(savedPrefs.outputDir.trim()),
  );

  const batch = $state(createBatchQueue<QueueItem>(autoSendToPremiere));
  const queue = $derived(batch.items);
  let probing = $state(false);
  const settingUp = $derived(downloading || settingUpBinary);
  let errorMessage = $state<string | null>(null);

  $effect(() => {
    onActiveJobChange(batch.busy);
  });

  $effect(() => {
    onBusyChange?.(settingUp || deleting);
  });

  $effect(() => {
    savePreferences<SeparatorPrefs>(PREFS_KEY, {
      selectedModelId,
      selectedDevice,
      selectedStems: [...selectedStems],
      outputFormat,
      remuxVideoMode,
      outputDir: outputDirIsCustom ? outputDir : null,
    });
  });

  const selectedModel = $derived(
    status?.models.find((m) => m.id === selectedModelId) ?? status?.models[0] ?? null,
  );
  const availableStems = $derived<readonly SeparationStemId[]>(
    selectedModel?.stems ?? ["vocals", "instrumental"],
  );
  const effectiveSelectedStems = $derived.by(() => {
    if (!selectedModel) return selectedStems;
    const allowed = new Set(availableStems);
    const filtered = selectedStems.filter((s) => allowed.has(s));
    return filtered.length > 0 ? filtered : [...availableStems];
  });
  const allStemsSelected = $derived(effectiveSelectedStems.length === availableStems.length);
  const isTwoStemModel = $derived(
    availableStems.length === 2 &&
      availableStems.includes("vocals") &&
      availableStems.includes("instrumental"),
  );
  const twoStemMode = $derived<SeparationMode>(deriveLegacyMode(effectiveSelectedStems));

  function selectTwoStemMode(mode: SeparationMode) {
    selectedStems =
      mode === "vocals"
        ? ["vocals"]
        : mode === "instrumental"
          ? ["instrumental"]
          : ["vocals", "instrumental"];
  }

  $effect(() => {
    if (!selectedModel) return;
    const allowed = new Set(availableStems);
    const valid = selectedStems.filter((s) => allowed.has(s));
    if (valid.length === 0) {
      selectedStems = [...availableStems];
    } else if (valid.length !== selectedStems.length) {
      selectedStems = valid;
    }
  });

  function toggleStem(stem: SeparationStemId) {
    if (effectiveSelectedStems.includes(stem)) {
      if (effectiveSelectedStems.length === 1) return;
      selectedStems = effectiveSelectedStems.filter((s) => s !== stem);
    } else {
      selectedStems = [...effectiveSelectedStems, stem];
    }
  }

  function selectAllStems() {
    selectedStems = [...availableStems];
  }

  function deriveLegacyMode(stems: readonly SeparationStemId[]): SeparationMode {
    if (stems.length === 1 && stems[0] === "vocals") return "vocals";
    if (!stems.includes("vocals")) return "instrumental";
    return "both";
  }
  const modelReady = $derived(Boolean(selectedModel?.installed));
  const binaryReady = $derived(Boolean(status?.bsRoformerBinaryReady));
  const hasVideoInQueue = $derived(queue.some((q) => q.media.mediaKind !== "audio"));
  const toolReady = $derived(toolchainReady && binaryReady && modelReady);
  const deviceOptions = $derived(status?.devices ?? []);
  const selectedDeviceOption = $derived(
    deviceOptions.find((d) => d.id === selectedDevice) ?? deviceOptions[0] ?? null,
  );
  const bestProvider = $derived.by(() => {
    if (selectedDeviceOption) return selectedDeviceOption.shortLabel;
    const eps = status?.executionProviders ?? [];
    if (eps.some((p) => p === "cuda" || p === "metal" || p === "vulkan")) return "GPU";
    return "CPU";
  });

  export function modelStatus() {
    return status;
  }

  export async function refreshStatus() {
    if (!isDesktopRuntime) return;
    try {
      const next = await desktopRpc.getVocalSeparatorStatus();
      status = next;
      if (!next.models.some((m) => m.id === selectedModelId) && next.models[0]) {
        selectedModelId = next.models[0].id;
      }
      if (
        Array.isArray(next.devices) &&
        !next.devices.some((d) => d.id === selectedDevice && d.available)
      ) {
        selectedDevice = next.defaultDevice ?? "auto";
      }
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleDownloadModel(modelId: SeparationModelId = selectedModelId) {
    if (!isDesktopRuntime || settingUp || deleting) return;
    downloading = true;
    cancellingDownload = false;
    errorMessage = null;
    try {
      status = await desktopRpc.downloadSeparationModel({ modelId });
      const label = status.models.find((m) => m.id === modelId)?.label ?? "Model";
      toast.success(`${label} downloaded`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes(DOWNLOAD_CANCELLED_MESSAGE)) {
        toast.info(DOWNLOAD_CANCELLED_MESSAGE);
      } else {
        errorMessage = msg;
        toast.error(msg);
      }
      void refreshStatus();
    } finally {
      setupProgress = null;
      cancellingDownload = false;
      downloading = false;
    }
  }

  async function handleInstallRuntime() {
    if (!isDesktopRuntime || settingUp || deleting) return;
    settingUpBinary = true;
    cancellingDownload = false;
    errorMessage = null;
    try {
      status = await desktopRpc.ensureBsRoformerBinary();
      toast.success("BSRoformer.cpp runtime installed");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes(DOWNLOAD_CANCELLED_MESSAGE)) {
        toast.info(DOWNLOAD_CANCELLED_MESSAGE);
      } else {
        errorMessage = msg;
        toast.error(msg);
      }
      void refreshStatus();
    } finally {
      setupProgress = null;
      cancellingDownload = false;
      settingUpBinary = false;
    }
  }

  async function handleCancelDownload() {
    if (!isDesktopRuntime || !settingUp || cancellingDownload) return;
    cancellingDownload = true;
    try {
      await desktopRpc.cancelDownload({ target: "separation" });
    } catch (err) {
      cancellingDownload = false;
      const msg = err instanceof Error ? err.message : String(err);
      errorMessage = msg;
      toast.error(msg);
    }
  }

  async function handleDeleteModel(modelId: SeparationModelId = selectedModelId) {
    if (!isDesktopRuntime || settingUp || deleting || batch.busy) return;
    deleting = true;
    errorMessage = null;
    try {
      const label = status?.models.find((m) => m.id === modelId)?.label ?? "Model";
      status = await desktopRpc.deleteSeparationModel({ modelId });
      deleteConfirmDialogOpen = false;
      toast.success(`${label} deleted`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errorMessage = msg;
      toast.error(msg);
    } finally {
      deleting = false;
    }
  }

  function handleProbeResults(results: ProbeFileResult[], project?: PremiereProject): number {
    const valid: MediaInfo[] = [];
    const rejected: string[] = [];

    for (const entry of results) {
      if (entry.ok) {
        if (!entry.media.hasAudio) {
          rejected.push(`${entry.media.fileName} (no audio track)`);
        } else {
          valid.push(entry.media);
        }
      } else {
        rejected.push(`${entry.fileName} (${entry.message})`);
      }
    }

    const additions: QueueItem[] = [];
    if (valid.length > 0) {
      const existing = new Set(queue.map((q) => normalizePathKey(q.media.filePath)));
      for (const media of valid) {
        const key = normalizePathKey(media.filePath);
        if (existing.has(key)) continue;
        existing.add(key);
        additions.push({
          id: crypto.randomUUID(),
          premiereProject: project,
          media,
          status: "queued",
          progress: null,
          result: null,
          error: null,
        });
      }
      if (additions.length > 0) {
        batch.items = [...queue, ...additions];
        if (!outputDir) {
          outputDir = dirNameOf(additions[0]!.media.filePath) || null;
          outputDirIsCustom = false;
        }
      }
    }

    if (rejected.length > 0) {
      errorMessage = `Skipped: ${rejected.slice(0, 3).join(", ")}${rejected.length > 3 ? ` +${rejected.length - 3} more` : ""}`;
    }
    return additions.length;
  }

  export async function enqueuePaths(
    filePaths: string[],
    project?: PremiereProject,
  ): Promise<number> {
    if (
      !isDesktopRuntime ||
      !toolchainReady ||
      probing ||
      settingUp ||
      deleting ||
      batch.busy ||
      isUpdating
    ) {
      return 0;
    }
    if (filePaths.length === 0) return 0;
    errorMessage = null;
    probing = true;
    try {
      const probed = await desktopRpc.probeMediaFiles({ filePaths });
      return handleProbeResults(probed, project);
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
      return 0;
    } finally {
      probing = false;
    }
  }

  async function handlePickFiles() {
    if (
      !isDesktopRuntime ||
      !toolchainReady ||
      probing ||
      settingUp ||
      deleting ||
      batch.busy ||
      isUpdating
    ) {
      return;
    }
    errorMessage = null;
    probing = true;
    try {
      const picked = await desktopRpc.pickMediaFiles();
      handleProbeResults(picked);
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      probing = false;
    }
  }

  async function handlePickOutputFolder() {
    if (!isDesktopRuntime || batch.busy) return;
    try {
      const folder = await desktopRpc.pickOutputFolder({
        startingFolder: outputDir ?? undefined,
      });
      if (folder) {
        outputDir = folder;
        outputDirIsCustom = true;
      }
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  function removeItem(id: string) {
    if (batch.busy) return;
    batch.items = queue.filter((q) => q.id !== id);
    if (queue.length === 0 && !outputDirIsCustom) outputDir = null;
  }

  function handleReset() {
    if (batch.busy) return;
    batch.items = [];
    if (!outputDirIsCustom) outputDir = null;
    errorMessage = null;
  }

  async function handleStart() {
    if (
      !isDesktopRuntime ||
      queue.length === 0 ||
      probing ||
      batch.busy ||
      !toolReady ||
      isUpdating
    )
      return;
    errorMessage = null;

    try {
      await batch.start((pending) =>
        desktopRpc.startBatchSeparation({
          items: pending.map((item) => ({
            id: item.id,
            inputPath: item.media.filePath,
            outputDir: outputDir ?? dirNameOf(item.media.filePath),
            modelId: selectedModelId,
            mode: deriveLegacyMode(effectiveSelectedStems),
            selectedStems: [...effectiveSelectedStems],
            outputFormat,
            device: selectedDevice,
            remuxVideoInstrumental: remuxVideoMode === "instrumental",
            remuxVideoDualTrack: remuxVideoMode === "dual",
          })),
        }),
      );
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleCancel() {
    try {
      await batch.cancel(desktopRpc.cancelSeparation);
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  onMount(() => {
    void refreshStatus();
    const unsubs = [
      onRpcMessage("separationSetupProgress", (p) => {
        setupProgress = p.stage === "ready" || !settingUp ? null : p;
      }),
      onRpcMessage("separateItemStart", ({ jobId, itemId }) => batch.progress(jobId, itemId, null)),
      onRpcMessage("separateItemProgress", ({ jobId, itemId, ...progress }) =>
        batch.progress(jobId, itemId, progress),
      ),
      onRpcMessage("separateItemComplete", ({ jobId, itemId, ...result }) =>
        batch.complete(jobId, itemId, result),
      ),
      onRpcMessage("separateItemError", ({ jobId, itemId, message }) =>
        batch.fail(jobId, itemId, message),
      ),
      onRpcMessage("separateBatchComplete", ({ jobId, ...res }) => {
        if (batch.finish(jobId, res.results)) {
          if (res.failedCount === 0) {
            toast.success(
              res.completedCount === 1
                ? "Stem separation complete"
                : `Separated ${res.completedCount} files`,
            );
          } else if (res.completedCount === 0) {
            toast.error(
              res.failedCount === 1
                ? "Stem separation failed"
                : `${res.failedCount} separations failed`,
            );
          } else {
            toast.warning(`Separated ${res.completedCount}, ${res.failedCount} failed`);
          }
        }
      }),
      onRpcMessage("batchStopped", ({ jobId, error }) => {
        if (!batch.stop(jobId, error)) return;
        if (error) toast.error(error);
        else toast.info("Separation cancelled");
      }),
    ];
    return () => {
      for (const unsub of unsubs) unsub();
    };
  });
</script>

<div class="flex flex-col gap-5">
  <header class="flex items-start justify-between gap-3">
    <div>
      <div class="flex items-center gap-2">
        <h1 class="text-base font-semibold tracking-tight">Stem Separator</h1>
        <span
          class="border-border bg-secondary text-secondary-foreground rounded-md border px-1.5 py-0.5 text-[11px] font-medium"
        >
          BSRoformer.cpp · {bestProvider}
        </span>
      </div>
      <p class="text-muted-foreground text-xs">
        Separate vocals, instrumental, or individual instruments directly on your computer.
      </p>
    </div>
  </header>

  {#if isDesktopRuntime && toolchain && !toolchain.ready}
    <div
      class="border-border bg-card/50 flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed px-6 py-10 text-center"
    >
      <p class="text-sm font-medium">FFmpeg setup required</p>
      <p class="text-muted-foreground max-w-sm text-xs">
        FFmpeg decodes input audio, encodes stems, and remuxes optional video tracks.
      </p>
      <Button disabled={isUpdating} onclick={onInstallToolchain}>
        <HugeiconsIcon icon={Download01Icon} size={14} />
        Setup FFmpeg
      </Button>
    </div>
  {:else if isDesktopRuntime && status && selectedModel}
    <div class="border-border bg-card flex flex-col gap-2 rounded-xl border px-2.5 py-2">
      <div class="flex items-center gap-2">
        <span class="text-muted-foreground w-12 shrink-0 text-xs font-medium">Model</span>
        <div class="min-w-0 flex-1">
          <Select.Root
            type="single"
            bind:value={selectedModelId}
            disabled={settingUp || batch.busy}
          >
            <Select.Trigger class="w-full text-xs">
              {formatModelLabel(selectedModel.label, selectedModel.sizeBytes)}
            </Select.Trigger>
            <Select.Content>
              {#each status.models as model (model.id)}
                <ModelSelectItem
                  value={model.id}
                  label={formatModelLabel(model.label, model.sizeBytes)}
                  title={model.label}
                  description={model.description}
                  fields={[
                    { label: "Best for", value: model.bestFor ?? "—" },
                    { label: "Stems", value: `${model.stemCount ?? 2} stems`, tabular: true },
                    {
                      label: "Stem output",
                      value: model.stemsLabel ?? "Vocals, Instrumental",
                      fullWidth: true,
                    },
                    {
                      label: "Sample rate",
                      value: model.sampleRateLabel ?? "44.1 kHz stereo",
                      tabular: true,
                    },
                    { label: "Size", value: formatBytes(model.sizeBytes), tabular: true },
                  ]}
                />
              {/each}
            </Select.Content>
          </Select.Root>
        </div>
        <div class="flex shrink-0 items-center gap-0.5">
          {#if selectedModel.installed}
            {#if !binaryReady}
              {#if settingUpBinary}
                <Hint text={cancellingDownload ? "Cancelling..." : "Cancel download"}>
                  {#snippet children(props)}
                    <Button
                      {...props}
                      variant="outline"
                      size="icon-sm"
                      class="shrink-0"
                      aria-label="Cancel download"
                      disabled={cancellingDownload}
                      onclick={handleCancelDownload}
                    >
                      <HugeiconsIcon icon={Cancel01Icon} size={15} />
                    </Button>
                  {/snippet}
                </Hint>
              {:else}
                <Hint text="Install BSRoformer.cpp runtime">
                  {#snippet children(props)}
                    <Button
                      {...props}
                      size="icon-sm"
                      class="shrink-0"
                      aria-label="Install runtime"
                      disabled={settingUp || deleting || batch.busy}
                      onclick={handleInstallRuntime}
                    >
                      <HugeiconsIcon icon={Download01Icon} size={15} />
                    </Button>
                  {/snippet}
                </Hint>
              {/if}
            {/if}
            <Hint text="Delete model">
              {#snippet children(props)}
                <Button
                  {...props}
                  variant="ghost"
                  size="icon-sm"
                  class="text-muted-foreground hover:text-destructive shrink-0"
                  aria-label="Delete model"
                  disabled={settingUp || deleting || batch.busy}
                  onclick={() => (deleteConfirmDialogOpen = true)}
                >
                  <HugeiconsIcon icon={Delete02Icon} size={15} />
                </Button>
              {/snippet}
            </Hint>
          {:else if downloading}
            <Hint text={cancellingDownload ? "Cancelling..." : "Cancel download"}>
              {#snippet children(props)}
                <Button
                  {...props}
                  variant="outline"
                  size="icon-sm"
                  class="shrink-0"
                  aria-label="Cancel download"
                  disabled={cancellingDownload}
                  onclick={handleCancelDownload}
                >
                  <HugeiconsIcon icon={Cancel01Icon} size={15} />
                </Button>
              {/snippet}
            </Hint>
          {:else}
            <Hint text={`Download (${formatBytes(selectedModel.sizeBytes)})`}>
              {#snippet children(props)}
                <Button
                  {...props}
                  size="icon-sm"
                  class="shrink-0"
                  aria-label="Download model"
                  disabled={settingUp || deleting || batch.busy}
                  onclick={() => handleDownloadModel(selectedModelId)}
                >
                  <HugeiconsIcon icon={Download01Icon} size={15} />
                </Button>
              {/snippet}
            </Hint>
          {/if}
        </div>
      </div>

      {#if deviceOptions.length > 0}
        <div class="flex items-center gap-2">
          <span class="text-muted-foreground w-12 shrink-0 text-xs font-medium">Device</span>
          <div class="min-w-0 flex-1">
            <Select.Root
              type="single"
              bind:value={selectedDevice}
              disabled={!binaryReady || settingUp || batch.busy}
            >
              <Select.Trigger class="w-full text-xs">
                {selectedModel.installed && !binaryReady
                  ? "Runtime not installed"
                  : !binaryReady
                    ? "Model not downloaded"
                    : (selectedDeviceOption?.label ?? "Auto")}
              </Select.Trigger>
              <Select.Content>
                {#each deviceOptions as opt (opt.id)}
                  <Select.Item
                    value={opt.id}
                    disabled={!opt.available}
                    label={opt.available || !opt.reason
                      ? opt.label
                      : `${opt.label} · ${opt.reason}`}
                    class="text-xs"
                  />
                {/each}
              </Select.Content>
            </Select.Root>
          </div>
        </div>
      {/if}

      {#if settingUp && setupProgress}
        <div class="flex flex-col gap-1.5 pt-0.5">
          <div class="flex items-center justify-between text-xs">
            <span class="truncate font-medium">{setupProgress.message}</span>
            {#if setupProgress.percent !== undefined}
              <span class="text-muted-foreground tabular-nums">{setupProgress.percent}%</span>
            {/if}
          </div>
          <div class="bg-secondary h-1.5 w-full overflow-hidden rounded-full">
            {#if setupProgress.percent !== undefined}
              <div
                class="bg-primary h-full transition-all duration-150"
                style:width={`${setupProgress.percent}%`}
              ></div>
            {:else}
              <div class="bg-primary h-full w-1/3 animate-pulse rounded-full"></div>
            {/if}
          </div>
        </div>
      {/if}
    </div>
  {/if}

  {#if queue.length === 0}
    <button
      type="button"
      class="group border-border bg-card/50 hover:border-foreground/30 hover:bg-card disabled:hover:border-border disabled:hover:bg-card/50 flex cursor-pointer flex-col items-center justify-center gap-3 rounded-lg border border-dashed px-6 py-12 text-center transition-colors disabled:cursor-not-allowed disabled:opacity-50"
      disabled={probing || !toolchainReady || settingUp || deleting || isUpdating}
      onclick={handlePickFiles}
    >
      <div
        class="border-border bg-background text-muted-foreground group-hover:text-foreground group-disabled:text-muted-foreground flex size-11 items-center justify-center rounded-full border transition-colors"
      >
        <HugeiconsIcon icon={KeyframesMultipleRemoveIcon} size={20} />
      </div>
      <div class="space-y-1">
        <p class="text-sm font-medium">
          {probing ? "Inspecting media..." : "Select audio or video files"}
        </p>
        <p class="text-muted-foreground text-xs">
          Isolate vocals, instrumental, or 6 instrument stems locally (optional video remux)
        </p>
      </div>
    </button>
  {:else}
    <section class="flex flex-col gap-2">
      {#each queue as item (item.id)}
        {const isAudio = $derived(item.media.mediaKind === "audio")}
        {const desc = $derived(
          item.status === "completed" && item.result
            ? `Done${item.result.executionProvider ? ` (${item.result.executionProvider.toUpperCase()})` : ""} in ${(item.result.durationMs / 1000).toFixed(1)}s`
            : item.status === "running" && item.progress
              ? item.progress.message
              : `${isAudio ? "Audio" : "Video (audio extracted)"} · ${formatDuration(item.media.durationSeconds)}`,
        )}
        {#snippet itemFooter()}
          <div class="flex w-full flex-col gap-2">
            {#if item.status === "running" && item.progress}
              <div class="bg-secondary h-1.5 w-full overflow-hidden rounded-full">
                <div
                  class="bg-primary h-full transition-all duration-150"
                  style:width={`${item.progress.percent}%`}
                ></div>
              </div>
            {/if}
            {#if item.error}
              <p
                class="border-destructive/40 bg-destructive/10 text-destructive rounded-md border px-2.5 py-1.5 text-xs"
              >
                {item.error}
              </p>
            {/if}
            {#if item.result}
              {const res = $derived(item.result)}
              {const stemEntries = $derived.by(() => {
                if (res.stemPaths && Object.keys(res.stemPaths).length > 0) {
                  return Object.entries(res.stemPaths).filter(
                    (entry): entry is [SeparationStemId, string] => Boolean(entry[1]),
                  );
                }
                const fallback: Array<[SeparationStemId, string]> = [];
                if (res.vocalsPath) fallback.push(["vocals", res.vocalsPath]);
                if (res.instrumentalPath) fallback.push(["instrumental", res.instrumentalPath]);
                return fallback;
              })}
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-1.5">
                  {#each stemEntries as [stem, filePath] (stem)}
                    <Button
                      variant="outline"
                      size="sm"
                      onclick={() => void desktopRpc.openFile({ filePath })}
                    >
                      <HugeiconsIcon icon={PlayIcon} size={12} />
                      {STEM_LABELS[stem] ?? stem}
                    </Button>
                  {/each}
                  {#if res.remuxedVideoPath}
                    {const rPath = $derived(res.remuxedVideoPath)}
                    <Button
                      variant="outline"
                      size="sm"
                      onclick={() => void desktopRpc.revealFile({ filePath: rPath })}
                    >
                      <HugeiconsIcon icon={Folder01Icon} size={12} />
                      Video
                    </Button>
                  {/if}
                </div>
                <PremiereButton result={res} />
                {#if res.vocalsPath}
                  {const vPath = $derived(res.vocalsPath)}
                  <Button
                    variant="secondary"
                    size="sm"
                    onclick={() => onHandoff("transcribe", [vPath], item.premiereProject)}
                  >
                    <HugeiconsIcon icon={SpeachToTextIcon} size={12} />
                    Transcribe vocals
                  </Button>
                {/if}
              </div>
              {#if res.deviceWarning}
                <p class="text-[11px] text-amber-500">{res.deviceWarning}</p>
              {/if}
            {/if}
          </div>
        {/snippet}

        <Attachment
          title={item.media.fileName}
          icon={isAudio ? FileAudioIcon : Video01Icon}
          badge={isAudio ? "Audio" : "Video → Stems"}
          description={item.premiereProject
            ? `${desc} · Premiere Pro · ${item.premiereProject.name}`
            : desc}
          footer={item.status === "running" || item.error || item.result ? itemFooter : undefined}
        >
          {#snippet actions()}
            {#if item.status === "completed"}
              <HugeiconsIcon icon={CheckmarkCircle02Icon} size={15} class="text-emerald-500" />
            {:else if !batch.busy}
              <Button
                variant="ghost"
                class="text-muted-foreground hover:text-foreground h-max w-max p-1"
                aria-label="Remove"
                onclick={() => removeItem(item.id)}
              >
                <HugeiconsIcon icon={Cancel01Icon} size={14} />
              </Button>
            {/if}
          {/snippet}
        </Attachment>
      {/each}

      {#if !batch.busy}
        <div class="flex justify-end">
          <Button
            variant="ghost"
            class="text-muted-foreground hover:text-foreground mr-1 h-auto items-end gap-1 p-0 text-xs leading-none hover:bg-transparent dark:hover:bg-transparent"
            disabled={probing || settingUp || deleting || isUpdating}
            onclick={handlePickFiles}
          >
            <HugeiconsIcon icon={Add01Icon} size={10} class="size-2.5" />
            add
          </Button>
        </div>
      {/if}
    </section>

    <section class="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div class="flex flex-col gap-1.5 sm:col-span-2">
        <div class="flex items-center justify-between gap-2">
          <span class="text-muted-foreground text-xs font-medium">
            {isTwoStemModel ? "Stems" : `Stems (${availableStems.length})`}
          </span>
          {#if !isTwoStemModel && availableStems.length > 2 && !allStemsSelected}
            <button
              type="button"
              disabled={batch.busy}
              class="text-muted-foreground hover:text-foreground cursor-pointer text-[11px] disabled:opacity-50"
              onclick={selectAllStems}
            >
              Select all
            </button>
          {/if}
        </div>
        {#if isTwoStemModel}
          <div class="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Stems">
            {#each TWO_STEM_OPTIONS as option (option.mode)}
              {const active = $derived(twoStemMode === option.mode)}
              <button
                type="button"
                role="radio"
                aria-checked={active}
                disabled={batch.busy}
                class="cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 {active
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-card text-muted-foreground hover:text-foreground'}"
                onclick={() => selectTwoStemMode(option.mode)}
              >
                {option.label}
              </button>
            {/each}
          </div>
        {:else}
          <div class="flex flex-wrap items-center gap-1.5">
            {#each availableStems as stem (stem)}
              {const active = $derived(effectiveSelectedStems.includes(stem))}
              <button
                type="button"
                disabled={batch.busy}
                class="cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 {active
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-card text-muted-foreground hover:text-foreground'}"
                onclick={() => toggleStem(stem)}
              >
                {STEM_LABELS[stem] ?? stem}
              </button>
            {/each}
          </div>
        {/if}
      </div>

      <div class="flex flex-col gap-1.5 sm:col-span-2">
        <span class="text-muted-foreground text-xs font-medium">Audio Format</span>
        <Select.Root type="single" bind:value={outputFormat} disabled={batch.busy}>
          <Select.Trigger class="w-full text-xs">
            {AUDIO_FORMAT_LABELS[outputFormat]}
          </Select.Trigger>
          <Select.Content>
            {#each Object.entries(AUDIO_FORMAT_LABELS) as [value, label]}
              <Select.Item {value} {label} class="text-xs" />
            {/each}
          </Select.Content>
        </Select.Root>
      </div>

      {#if hasVideoInQueue}
        <div class="flex flex-col gap-1.5 sm:col-span-2">
          <span class="text-muted-foreground text-xs font-medium">Video Remux</span>
          <Select.Root type="single" bind:value={remuxVideoMode} disabled={batch.busy}>
            <Select.Trigger class="w-full text-xs">
              {remuxVideoMode === "dual"
                ? "Dual track (Vocals + Inst)"
                : remuxVideoMode === "instrumental"
                  ? "Replace audio with Instrumental"
                  : "Stems only (no video copy)"}
            </Select.Trigger>
            <Select.Content>
              <Select.Item value="none" label="Stems only (no video copy)" class="text-xs" />
              <Select.Item
                value="instrumental"
                label="Replace audio with Instrumental"
                class="text-xs"
              />
              <Select.Item value="dual" label="Dual track (Vocals + Inst)" class="text-xs" />
            </Select.Content>
          </Select.Root>
        </div>
      {/if}

      <div class="flex flex-col gap-1.5 sm:col-span-2">
        <span class="text-muted-foreground text-xs font-medium">Output Folder</span>
        <div class="flex items-center gap-2">
          <Input
            bind:value={
              () => outputDir ?? "",
              (v) => {
                const next = v.trim() || null;
                outputDir = next;
                outputDirIsCustom = Boolean(next);
              }
            }
            disabled={batch.busy}
            placeholder="Same folder as source file"
            class="h-8 font-mono text-xs md:text-xs"
          />
          <Button
            variant="outline"
            size="icon"
            aria-label="Choose output folder"
            disabled={batch.busy}
            onclick={handlePickOutputFolder}
          >
            <HugeiconsIcon icon={Folder01Icon} size={14} />
          </Button>
        </div>
      </div>
    </section>

    <div class="flex items-center justify-end gap-2">
      {#if batch.busy}
        <Button
          variant="destructive"
          size="sm"
          disabled={batch.starting || batch.cancelling}
          onclick={handleCancel}
        >
          <HugeiconsIcon icon={Cancel01Icon} size={14} />
          {batch.cancelling ? "Cancelling..." : "Cancel"}
        </Button>
      {:else}
        <Button variant="ghost" size="icon" aria-label="Clear" onclick={handleReset}>
          <HugeiconsIcon icon={Cancel01Icon} size={14} />
        </Button>
        <Button
          class="px-3.5"
          disabled={!toolReady || probing || settingUp || deleting || isUpdating}
          onclick={handleStart}
        >
          {batch.action === "repeat"
            ? "Separate again"
            : batch.action === "retry"
              ? "Retry failed"
              : batch.action === "remaining"
                ? "Run remaining"
                : "Separate"}
        </Button>
      {/if}
    </div>
  {/if}

  {#if errorMessage}
    <div
      class="border-destructive/40 bg-destructive/10 text-destructive flex items-start gap-2.5 rounded-lg border p-3.5 text-xs"
    >
      <HugeiconsIcon icon={AlertCircleIcon} size={16} class="mt-0.5 shrink-0" />
      <p class="min-w-0 flex-1 break-words whitespace-pre-wrap">{errorMessage}</p>
      <button
        type="button"
        aria-label="Dismiss error"
        class="cursor-pointer opacity-70 hover:opacity-100"
        onclick={() => (errorMessage = null)}
      >
        <HugeiconsIcon icon={Cancel01Icon} size={14} />
      </button>
    </div>
  {/if}
</div>

<Dialog.Root
  open={deleteConfirmDialogOpen}
  onOpenChange={(open) => {
    if (!deleting) deleteConfirmDialogOpen = open;
  }}
>
  <Dialog.Content
    class="w-[calc(100%-2rem)] max-w-sm"
    showCloseButton={!deleting}
    onEscapeKeydown={(e) => {
      if (deleting) e.preventDefault();
    }}
    onInteractOutside={(e) => {
      if (deleting) e.preventDefault();
    }}
  >
    {#if selectedModel}
      <Dialog.Header>
        <Dialog.Title>Delete model?</Dialog.Title>
        <Dialog.Description>
          Remove <span class="text-foreground font-medium">{selectedModel.label}</span>
          ({formatBytes(selectedModel.sizeBytes)}) from disk. You can re-download it anytime.
        </Dialog.Description>
      </Dialog.Header>
      <Dialog.Footer>
        <Button
          variant="outline"
          disabled={deleting}
          onclick={() => (deleteConfirmDialogOpen = false)}
        >
          Cancel
        </Button>
        <Button
          variant="destructive"
          disabled={deleting}
          onclick={() => handleDeleteModel(selectedModel.id)}
        >
          {deleting ? "Deleting..." : "Delete"}
        </Button>
      </Dialog.Footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>
