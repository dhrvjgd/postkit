<script lang="ts">
  import { CheckmarkCircle02Icon, Download01Icon, Folder01Icon } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import type { InstallProgress, ToolchainSource, ToolchainStatus } from "@postkit/media/rpc";

  import Hint from "#lib/components/Hint.svelte";
  import PremiereSettings from "#lib/components/PremiereSettings.svelte";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { desktopRpc, isDesktopRuntime } from "#lib/rpc.js";

  interface Props {
    toolchain: ToolchainStatus | null;
    installProgress: InstallProgress | null;
    installing: boolean;
    pickingExisting: boolean;
    busy: boolean;
    isUpdating: boolean;
    error: string | null;
    onDownload: () => Promise<void>;
    onUseExisting: () => Promise<void>;
  }

  let {
    toolchain,
    installProgress,
    installing,
    pickingExisting,
    busy,
    isUpdating,
    error,
    onDownload,
    onUseExisting,
  }: Props = $props();

  const ffmpegBusy = $derived(installing || pickingExisting);
  const actionsDisabled = $derived(!isDesktopRuntime || ffmpegBusy || busy || isUpdating);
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

  async function revealBinary(filePath: string) {
    if (!isDesktopRuntime) return;
    try {
      await desktopRpc.revealFile({ filePath });
    } catch {
      // Ignore reveal errors.
    }
  }
</script>

<div class="flex flex-col gap-5">
  <header class="space-y-1">
    <h1 class="text-foreground text-lg font-semibold tracking-tight">Settings</h1>
    <p class="text-muted-foreground text-xs">Configure integrations and dependencies.</p>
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
            <Hint text={toolchain.ffmpegPath} contentClass="break-all" stripTriggerAttrs>
              {#snippet children(props)}
                <p {...props} class="text-foreground truncate font-mono text-xs">
                  {toolchain.ffmpegPath}
                </p>
              {/snippet}
            </Hint>
          </div>
          {#if toolchain.ffprobePath}
            <div class="min-w-0">
              <p class="text-muted-foreground text-[11px]">ffprobe</p>
              <Hint text={toolchain.ffprobePath} contentClass="break-all" stripTriggerAttrs>
                {#snippet children(props)}
                  <p {...props} class="text-foreground truncate font-mono text-xs">
                    {toolchain.ffprobePath}
                  </p>
                {/snippet}
              </Hint>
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

    {#if busy}
      <p class="text-muted-foreground text-[11px]">
        Finish or cancel active jobs, downloads, or builds before changing the FFmpeg location.
      </p>
    {:else}
      <p class="text-muted-foreground text-[11px]">
        Downloading creates an <span class="font-mono">ffmpeg</span> folder inside the location you
        choose. For existing installs, select the <span class="font-mono">ffmpeg</span> executable
        (with <span class="font-mono">ffprobe</span> in the same folder).
      </p>
    {/if}
  </section>
</div>
