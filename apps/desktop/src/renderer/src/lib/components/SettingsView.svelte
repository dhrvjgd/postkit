<script lang="ts">
  import {
    CheckmarkCircle02Icon,
    Delete02Icon,
    Download01Icon,
    Folder01Icon,
  } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import type {
    InstallProgress,
    ToolchainSource,
    ToolchainStatus,
    TranscribeStatus,
    VocalSeparatorStatus,
  } from "@postkit/media/rpc";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";

  import PremiereSettings from "#lib/components/PremiereSettings.svelte";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { desktopRpc, isDesktopRuntime } from "#lib/rpc.js";

  interface Props {
    toolchain: ToolchainStatus | null;
    installProgress: InstallProgress | null;
    installing: boolean;
    pickingExisting: boolean;
    anyActiveJob: boolean;
    isUpdating: boolean;
    error: string | null;
    onDownload: () => Promise<void>;
    onUseExisting: () => Promise<void>;
    onRuntimeChanged: (runtime: "whisper" | "bsroformer") => void;
  }

  let {
    toolchain,
    installProgress,
    installing,
    pickingExisting,
    anyActiveJob,
    isUpdating,
    error,
    onDownload,
    onUseExisting,
    onRuntimeChanged,
  }: Props = $props();

  type RuntimeKey = "whisper" | "bsroformer";

  let transcribeStatus = $state<TranscribeStatus | null>(null);
  let separatorStatus = $state<VocalSeparatorStatus | null>(null);
  let loadingRuntimes = $state(false);
  let uninstalling = $state<RuntimeKey | null>(null);
  let runtimeError = $state<string | null>(null);

  const busy = $derived(installing || pickingExisting);
  const actionsDisabled = $derived(!isDesktopRuntime || busy || anyActiveJob || isUpdating);
  const progressPercent = $derived(
    installProgress?.percent !== undefined
      ? Math.min(100, Math.max(0, installProgress.percent))
      : undefined,
  );

  function formatSourceLabel(source?: ToolchainSource): string | null {
    if (source === "path") return "System PATH";
    if (source === "env") return "Custom";
    if (source === "managed") return "Managed";
    return null;
  }

  const ffmpegSourceLabel = $derived(formatSourceLabel(toolchain?.source));

  const whisperInstalledModels = $derived(
    transcribeStatus?.models.filter((m) => m.installed).length ?? 0,
  );
  const separatorInstalledModels = $derived(
    separatorStatus?.models.filter((m) => m.installed).length ?? 0,
  );

  interface RuntimeRow {
    id: RuntimeKey;
    title: string;
    subtitle: string;
    installed: boolean;
    source?: ToolchainSource;
    modelCount: number;
    blockedMessage: string;
  }

  const runtimeRows = $derived<RuntimeRow[]>([
    {
      id: "whisper",
      title: "whisper.cpp",
      subtitle: "Transcribe runtime",
      installed: Boolean(transcribeStatus?.binaryReady),
      source: transcribeStatus?.binarySource,
      modelCount: whisperInstalledModels,
      blockedMessage:
        whisperInstalledModels === 1
          ? "Delete the downloaded Whisper model first to uninstall."
          : `Delete the ${whisperInstalledModels} downloaded Whisper models first to uninstall.`,
    },
    {
      id: "bsroformer",
      title: "BSRoformer.cpp",
      subtitle: "Stem Separator runtime",
      installed: Boolean(separatorStatus?.bsRoformerBinaryReady),
      source: separatorStatus?.bsRoformerBinarySource,
      modelCount: separatorInstalledModels,
      blockedMessage:
        separatorInstalledModels === 1
          ? "Delete the downloaded Stem Separator model first to uninstall."
          : `Delete the ${separatorInstalledModels} downloaded Stem Separator models first to uninstall.`,
    },
  ]);

  async function refreshRuntimes() {
    if (!isDesktopRuntime) return;
    loadingRuntimes = true;
    try {
      const [nextTranscribe, nextSeparator] = await Promise.all([
        desktopRpc.getTranscribeStatus(),
        desktopRpc.getVocalSeparatorStatus(),
      ]);
      transcribeStatus = nextTranscribe;
      separatorStatus = nextSeparator;
    } catch (err) {
      runtimeError = err instanceof Error ? err.message : String(err);
    } finally {
      loadingRuntimes = false;
    }
  }

  async function handleUninstallRuntime(key: RuntimeKey) {
    if (!isDesktopRuntime || uninstalling || anyActiveJob || isUpdating) return;
    uninstalling = key;
    runtimeError = null;
    try {
      if (key === "whisper") {
        transcribeStatus = await desktopRpc.uninstallWhisperBinary();
        toast.success("whisper.cpp uninstalled");
      } else {
        separatorStatus = await desktopRpc.uninstallBsRoformerBinary();
        toast.success("BSRoformer.cpp uninstalled");
      }
      onRuntimeChanged(key);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      runtimeError = message;
      toast.error(message);
    } finally {
      uninstalling = null;
    }
  }

  async function revealBinary(filePath: string) {
    if (!isDesktopRuntime) return;
    try {
      await desktopRpc.revealFile({ filePath });
    } catch {
      // Ignore reveal errors.
    }
  }

  onMount(() => {
    void refreshRuntimes();
  });
</script>

<div class="flex flex-col gap-5">
  <header class="space-y-1">
    <h1 class="text-foreground text-lg font-semibold tracking-tight">Settings</h1>
    <p class="text-muted-foreground text-xs">Configure integrations, dependencies and runtimes.</p>
  </header>

  {#if isDesktopRuntime}
    <PremiereSettings />
  {/if}

  <section class="border-border bg-card flex flex-col gap-4 rounded-xl border p-4">
    <div class="flex items-start justify-between gap-3">
      <div class="space-y-0.5">
        <div class="flex items-center gap-2">
          <h2 class="text-foreground text-sm font-medium">FFmpeg location</h2>
          {#if ffmpegSourceLabel && toolchain?.ready}
            <Badge variant="secondary" class="text-[10px] font-normal">{ffmpegSourceLabel}</Badge>
          {/if}
        </div>
        <p class="text-muted-foreground text-xs">
          Used to inspect, convert, extract audio, and remux media. Requires both
          <span class="font-mono">ffmpeg</span> and <span class="font-mono">ffprobe</span>.
        </p>
      </div>
      {#if toolchain?.ready}
        <span class="text-foreground inline-flex shrink-0 items-center gap-1 text-xs font-medium">
          <HugeiconsIcon icon={CheckmarkCircle02Icon} size={15} />
          Ready
        </span>
      {/if}
    </div>

    {#if toolchain?.ffmpegPath}
      <div
        class="border-border bg-background/60 flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5"
      >
        <div class="min-w-0 flex-1 space-y-1">
          <div class="min-w-0">
            <p class="text-muted-foreground text-[11px]">ffmpeg</p>
            <p class="text-foreground truncate font-mono text-xs" title={toolchain.ffmpegPath}>
              {toolchain.ffmpegPath}
            </p>
          </div>
          {#if toolchain.ffprobePath}
            <div class="min-w-0">
              <p class="text-muted-foreground text-[11px]">ffprobe</p>
              <p class="text-foreground truncate font-mono text-xs" title={toolchain.ffprobePath}>
                {toolchain.ffprobePath}
              </p>
            </div>
          {/if}
        </div>
        {#if isDesktopRuntime}
          <Button
            variant="ghost"
            size="sm"
            class="shrink-0 text-xs"
            onclick={() => void revealBinary(toolchain.ffmpegPath!)}
          >
            Show
          </Button>
        {/if}
      </div>
    {:else if toolchain === null}
      <p class="text-muted-foreground text-xs">Checking FFmpeg status…</p>
    {:else}
      <p class="text-muted-foreground text-xs">No FFmpeg installation configured.</p>
    {/if}

    {#if installing}
      <div class="space-y-1.5">
        <div class="flex items-center justify-between gap-2 text-xs">
          <span class="text-muted-foreground truncate">
            {installProgress?.message ?? "Preparing FFmpeg download…"}
          </span>
          {#if progressPercent !== undefined}
            <span class="text-foreground shrink-0 font-medium tabular-nums">
              {progressPercent}%
            </span>
          {/if}
        </div>
        <div class="bg-secondary h-1.5 w-full overflow-hidden rounded-full">
          {#if progressPercent !== undefined}
            <div
              class="bg-primary h-full transition-all duration-150"
              style:width={`${progressPercent}%`}
            ></div>
          {:else}
            <div class="bg-primary h-full w-1/3 animate-pulse rounded-full"></div>
          {/if}
        </div>
      </div>
    {/if}

    {#if error}
      <p class="text-destructive text-xs break-words">{error}</p>
    {/if}

    <div class="flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={actionsDisabled} onclick={() => void onDownload()}>
        <HugeiconsIcon icon={Download01Icon} size={14} />
        {installing ? "Downloading…" : "Download to new folder…"}
      </Button>
      <Button
        variant="outline"
        size="sm"
        disabled={actionsDisabled}
        onclick={() => void onUseExisting()}
      >
        <HugeiconsIcon icon={Folder01Icon} size={14} />
        {pickingExisting ? "Checking…" : "Use existing…"}
      </Button>
    </div>

    {#if anyActiveJob}
      <p class="text-muted-foreground text-[11px]">
        Finish or cancel active jobs before changing the FFmpeg location.
      </p>
    {:else}
      <p class="text-muted-foreground text-[11px]">
        Downloading creates an <span class="font-mono">ffmpeg</span> folder inside the location you
        choose. For existing installs, select the <span class="font-mono">ffmpeg</span> executable
        (with <span class="font-mono">ffprobe</span> in the same folder).
      </p>
    {/if}
  </section>

  <section class="border-border bg-card flex flex-col gap-4 rounded-xl border p-4">
    <div class="space-y-0.5">
      <h2 class="text-foreground text-sm font-medium">Runtimes</h2>
      <p class="text-muted-foreground text-xs">
        Manage optional runtimes downloaded by PostKit. Delete all models for a runtime before
        uninstalling it.
      </p>
    </div>

    {#if runtimeError}
      <p class="text-destructive text-xs break-words">{runtimeError}</p>
    {/if}

    <div class="divide-border/70 divide-y">
      {#each runtimeRows as row (row.id)}
        {const rowSource = $derived(formatSourceLabel(row.source))}
        {const isManaged = $derived(row.source === "managed")}
        {const uninstallBlocked = $derived(row.modelCount > 0)}
        {const rowDisabled = $derived(
          !isDesktopRuntime ||
            uninstallBlocked ||
            Boolean(uninstalling) ||
            anyActiveJob ||
            isUpdating,
        )}
        <div class="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0">
          <div class="flex items-center justify-between gap-3">
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex items-center gap-2">
                <span class="text-foreground text-sm font-medium">{row.title}</span>
                {#if row.installed && rowSource}
                  <Badge variant="secondary" class="text-[10px] font-normal">{rowSource}</Badge>
                {/if}
              </div>
              <p class="text-muted-foreground text-xs">{row.subtitle}</p>
            </div>

            {#if loadingRuntimes && !transcribeStatus && !separatorStatus}
              <span class="text-muted-foreground shrink-0 text-xs">Checking…</span>
            {:else if !row.installed}
              <span class="text-muted-foreground shrink-0 text-xs">Not installed</span>
            {:else if isManaged}
              <Button
                variant="outline"
                size="sm"
                class="shrink-0"
                disabled={rowDisabled}
                onclick={() => void handleUninstallRuntime(row.id)}
              >
                <HugeiconsIcon icon={Delete02Icon} size={14} />
                {uninstalling === row.id ? "Uninstalling…" : "Uninstall"}
              </Button>
            {:else}
              <span class="text-muted-foreground shrink-0 text-xs">
                {row.source === "env" ? "External path" : "System install"}
              </span>
            {/if}
          </div>

          {#if row.installed && isManaged && uninstallBlocked}
            <p class="text-muted-foreground text-[11px]">{row.blockedMessage}</p>
          {/if}
        </div>
      {/each}
    </div>

    {#if anyActiveJob}
      <p class="text-muted-foreground text-[11px]">
        Finish or cancel active jobs before uninstalling runtimes.
      </p>
    {/if}
  </section>
</div>
