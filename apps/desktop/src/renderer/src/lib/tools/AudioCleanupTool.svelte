<script lang="ts">
  import {
    Add01Icon,
    AiMicIcon,
    AlertCircleIcon,
    Cancel01Icon,
    CheckmarkCircle02Icon,
    Delete02Icon,
    Download01Icon,
    FileAudioIcon,
    Folder01Icon,
    SpeachToTextIcon,
    Video01Icon,
  } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import { DOWNLOAD_CANCELLED_MESSAGE } from "@postkit/media/rpc";
  import type {
    AudioCleanupStatus,
    AudioOutputFormat,
    CleanupDeviceId,
    CleanupModelId,
    CleanupProgress,
    CleanupResult,
    InstallProgress,
    MediaInfo,
    PremiereProject,
    ProbeFileResult,
    ToolchainStatus,
    ToolId,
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

  interface QueueItem extends BatchItem<CleanupProgress, CleanupResult> {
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

  const AUDIO_FORMAT_LABELS: Record<AudioOutputFormat, string> = {
    wav: "WAV (Lossless)",
    flac: "FLAC (Lossless, smaller)",
    mp3: "MP3 (Smallest)",
  };

  const VALID_MODEL_IDS = new Set<CleanupModelId>(["deepfilternet3", "sidon-v0.1-q8_0"]);
  const VALID_DEVICE_IDS = new Set<CleanupDeviceId>(["auto", "gpu", "cpu"]);
  const PREFS_KEY = "postkit:prefs:audio-cleanup";

  interface CleanupPrefs {
    [key: string]: unknown;
    selectedModelId: CleanupModelId;
    selectedDevice: CleanupDeviceId;
    outputFormat: AudioOutputFormat;
    attenuationDb: number;
    outputDir: string | null;
  }

  const savedPrefs = loadPreferences<CleanupPrefs>(PREFS_KEY, {
    selectedModelId: "sidon-v0.1-q8_0",
    selectedDevice: "auto",
    outputFormat: "wav",
    attenuationDb: 100,
    outputDir: null,
  });

  let status = $state<AudioCleanupStatus | null>(null);
  let setupProgress = $state<InstallProgress | null>(null);
  let downloading = $state(false);
  let settingUpBinary = $state(false);
  let cancellingDownload = $state(false);
  let deleting = $state(false);
  let deleteConfirmDialogOpen = $state(false);

  let selectedModelId = $state<CleanupModelId>(
    VALID_MODEL_IDS.has(savedPrefs.selectedModelId)
      ? savedPrefs.selectedModelId
      : "sidon-v0.1-q8_0",
  );
  let selectedDevice = $state<CleanupDeviceId>(
    VALID_DEVICE_IDS.has(savedPrefs.selectedDevice) ? savedPrefs.selectedDevice : "auto",
  );
  let outputFormat = $state<AudioOutputFormat>(
    savedPrefs.outputFormat in AUDIO_FORMAT_LABELS ? savedPrefs.outputFormat : "wav",
  );
  let attenuationDb = $state<number>(
    Number.isFinite(savedPrefs.attenuationDb)
      ? Math.min(100, Math.max(1, Math.round(savedPrefs.attenuationDb)))
      : 100,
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
    savePreferences<CleanupPrefs>(PREFS_KEY, {
      selectedModelId,
      selectedDevice,
      outputFormat,
      attenuationDb,
      outputDir: outputDirIsCustom ? outputDir : null,
    });
  });

  const selectedModel = $derived(
    status?.models.find((m) => m.id === selectedModelId) ?? status?.models[0] ?? null,
  );
  const isCpuOnlyModel = $derived(Boolean(selectedModel?.cpuOnly));
  const modelReady = $derived(
    Boolean(selectedModel?.installed) &&
      (selectedModel?.id === "deepfilternet3" || Boolean(status?.crispAsrBinaryReady)),
  );
  const toolReady = $derived(toolchainReady && modelReady);
  const deviceOptions = $derived(status?.devices ?? []);
  const selectedDeviceOption = $derived(
    deviceOptions.find((d) => d.id === selectedDevice) ?? deviceOptions[0] ?? null,
  );
  const providerBadge = $derived(
    isCpuOnlyModel ? "CPU" : (selectedDeviceOption?.shortLabel ?? "CPU"),
  );

  export function modelStatus() {
    return status;
  }

  export async function refreshStatus() {
    if (!isDesktopRuntime) return;
    try {
      const next = await desktopRpc.getAudioCleanupStatus();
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

  async function handleDownloadModel(modelId: CleanupModelId = selectedModelId) {
    if (!isDesktopRuntime || settingUp || deleting) return;
    downloading = true;
    cancellingDownload = false;
    errorMessage = null;
    try {
      status = await desktopRpc.downloadCleanupModel({ modelId });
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
      status = await desktopRpc.ensureCrispAsrBinary();
      toast.success("CrispASR runtime installed");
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
      await desktopRpc.cancelDownload({ target: "cleanup" });
    } catch (err) {
      cancellingDownload = false;
      const msg = err instanceof Error ? err.message : String(err);
      errorMessage = msg;
      toast.error(msg);
    }
  }

  async function handleDeleteModel(modelId: CleanupModelId = selectedModelId) {
    if (!isDesktopRuntime || settingUp || deleting || batch.busy) return;
    deleting = true;
    errorMessage = null;
    try {
      const label = status?.models.find((m) => m.id === modelId)?.label ?? "Model";
      status = await desktopRpc.deleteCleanupModel({ modelId });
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
        desktopRpc.startBatchCleanup({
          items: pending.map((item) => ({
            id: item.id,
            inputPath: item.media.filePath,
            outputDir: outputDir ?? dirNameOf(item.media.filePath),
            modelId: selectedModelId,
            outputFormat,
            device: isCpuOnlyModel ? "cpu" : selectedDevice,
            attenuationDb: selectedModelId === "deepfilternet3" ? attenuationDb : undefined,
          })),
        }),
      );
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleCancel() {
    try {
      await batch.cancel(desktopRpc.cancelCleanup);
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  onMount(() => {
    void refreshStatus();
    const unsubs = [
      onRpcMessage("cleanupSetupProgress", (p) => {
        setupProgress = p.stage === "ready" || !settingUp ? null : p;
      }),
      onRpcMessage("cleanupItemStart", ({ jobId, itemId }) => batch.progress(jobId, itemId, null)),
      onRpcMessage("cleanupItemProgress", ({ jobId, itemId, ...progress }) =>
        batch.progress(jobId, itemId, progress),
      ),
      onRpcMessage("cleanupItemComplete", ({ jobId, itemId, ...result }) =>
        batch.complete(jobId, itemId, result),
      ),
      onRpcMessage("cleanupItemError", ({ jobId, itemId, message }) =>
        batch.fail(jobId, itemId, message),
      ),
      onRpcMessage("cleanupBatchComplete", ({ jobId, ...res }) => {
        if (batch.finish(jobId, res.results)) {
          if (res.failedCount === 0) {
            toast.success(
              res.completedCount === 1
                ? "Audio cleanup complete"
                : `Cleaned ${res.completedCount} files`,
            );
          } else if (res.completedCount === 0) {
            toast.error(
              res.failedCount === 1 ? "Audio cleanup failed" : `${res.failedCount} cleanups failed`,
            );
          } else {
            toast.warning(`Cleaned ${res.completedCount}, ${res.failedCount} failed`);
          }
        }
      }),
      onRpcMessage("batchStopped", ({ jobId, error }) => {
        if (!batch.stop(jobId, error)) return;
        if (error) toast.error(error);
        else toast.info("Cleanup cancelled");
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
        <h1 class="text-base font-semibold tracking-tight">Audio Cleanup</h1>
        <span
          class="border-border bg-secondary text-secondary-foreground rounded-md border px-1.5 py-0.5 text-[11px] font-medium"
        >
          {selectedModel?.runtimeLabel ?? "Cleanup"} · {providerBadge}
        </span>
      </div>
      <p class="text-muted-foreground text-xs">
        Remove background noise and restore speech directly on your computer.
      </p>
    </div>
  </header>

  {#if isDesktopRuntime && toolchain && !toolchain.ready}
    <div
      class="border-border bg-card/50 flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed px-6 py-10 text-center"
    >
      <p class="text-sm font-medium">FFmpeg setup required</p>
      <p class="text-muted-foreground max-w-sm text-xs">
        FFmpeg decodes input audio and encodes cleaned output files.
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
                    { label: "Best for", value: model.bestFor, fullWidth: true },
                    { label: "Sample rate", value: model.sampleRateLabel, tabular: true },
                    { label: "Size", value: formatBytes(model.sizeBytes), tabular: true },
                  ]}
                />
              {/each}
            </Select.Content>
          </Select.Root>
        </div>
        <div class="flex shrink-0 items-center gap-0.5">
          {#if selectedModel.installed}
            {#if !isCpuOnlyModel && !status.crispAsrBinaryReady}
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
                <Hint text="Install CrispASR runtime">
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

      <div class="flex items-center gap-2">
        <span class="text-muted-foreground w-12 shrink-0 text-xs font-medium">Device</span>
        <div class="min-w-0 flex-1">
          {#if isCpuOnlyModel}
            <Select.Root type="single" value="cpu" disabled>
              <Select.Trigger class="w-full text-xs">
                {selectedModel.installed ? "CPU" : "Model not downloaded"}
              </Select.Trigger>
              <Select.Content>
                <Select.Item value="cpu" label="CPU" class="text-xs" />
              </Select.Content>
            </Select.Root>
          {:else if deviceOptions.length > 0}
            <Select.Root
              type="single"
              bind:value={selectedDevice}
              disabled={!status.crispAsrBinaryReady || settingUp || batch.busy}
            >
              <Select.Trigger class="w-full text-xs">
                {selectedModel.installed && !status.crispAsrBinaryReady
                  ? "Runtime not installed"
                  : !status.crispAsrBinaryReady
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
          {/if}
        </div>
      </div>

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
        <HugeiconsIcon icon={AiMicIcon} size={20} />
      </div>
      <div class="space-y-1">
        <p class="text-sm font-medium">
          {probing ? "Inspecting media..." : "Select audio or video files"}
        </p>
        <p class="text-muted-foreground text-xs">
          Removes background noise and restores dialogue locally
        </p>
      </div>
    </button>
  {:else}
    <section class="flex flex-col gap-2">
      {#each queue as item (item.id)}
        {const isAudio = $derived(item.media.mediaKind === "audio")}
        {const desc = $derived(
          item.status === "completed" && item.result
            ? `Done (${item.result.executionProvider.toUpperCase()}) in ${(item.result.durationMs / 1000).toFixed(1)}s`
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
            {#if item.result?.deviceWarning}
              <p class="text-muted-foreground text-[11px]">{item.result.deviceWarning}</p>
            {/if}
            {#if item.result}
              <div class="flex flex-wrap items-center justify-between gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onclick={() => void desktopRpc.revealFile({ filePath: item.result!.outputPath })}
                >
                  <HugeiconsIcon icon={Folder01Icon} size={12} />
                  Show file
                </Button>
                <div class="flex flex-wrap items-center gap-1.5">
                  <PremiereButton result={item.result} />
                  <Button
                    variant="secondary"
                    size="sm"
                    onclick={() =>
                      onHandoff("transcribe", [item.result!.outputPath], item.premiereProject)}
                  >
                    <HugeiconsIcon icon={SpeachToTextIcon} size={12} />
                    Transcribe
                  </Button>
                </div>
              </div>
            {/if}
          </div>
        {/snippet}

        <Attachment
          title={item.media.fileName}
          icon={isAudio ? FileAudioIcon : Video01Icon}
          badge={isAudio ? "Audio" : "Video → Audio"}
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
      <div class="flex flex-col gap-1.5">
        <span class="text-muted-foreground text-xs font-medium">Output Format</span>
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

      {#if selectedModelId === "deepfilternet3"}
        <label class="flex flex-col gap-1.5">
          <span class="text-muted-foreground text-xs font-medium">
            Max noise reduction · {attenuationDb} dB
          </span>
          <input
            type="range"
            min="1"
            max="100"
            disabled={batch.busy}
            bind:value={attenuationDb}
            class="accent-primary mt-2 w-full cursor-pointer"
          />
        </label>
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
            ? "Clean again"
            : batch.action === "retry"
              ? "Retry failed"
              : batch.action === "remaining"
                ? "Run remaining"
                : "Clean audio"}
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
