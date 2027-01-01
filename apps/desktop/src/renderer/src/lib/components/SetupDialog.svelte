<script lang="ts">
  import { CheckmarkCircle02Icon, Download01Icon, Folder01Icon } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import type { InstallProgress, ToolchainStatus } from "@postkit/media/rpc";

  import Hint from "#lib/components/Hint.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
  } from "#lib/components/ui/dialog/index.js";

  interface Props {
    toolchain: ToolchainStatus;
    installProgress: InstallProgress | null;
    installing: boolean;
    pickingExisting: boolean;
    error: string | null;
    onDownload: () => Promise<void>;
    onUseExisting: () => Promise<void>;
    onContinue: () => void;
  }

  let {
    toolchain,
    installProgress,
    installing,
    pickingExisting,
    error,
    onDownload,
    onUseExisting,
    onContinue,
  }: Props = $props();

  let open = $state(true);
  let dismissed = $state(false);

  const ready = $derived(toolchain.ready);
  const busy = $derived(installing || pickingExisting);
  const progressPercent = $derived(
    installProgress?.percent !== undefined
      ? Math.min(100, Math.max(0, installProgress.percent))
      : undefined,
  );
</script>

{#if dismissed}
  <div
    class="bg-background fixed inset-0 z-50 flex min-h-screen flex-col items-center justify-center gap-3 p-6 text-center"
  >
    <p class="text-foreground text-sm font-medium">Setup required</p>
    <p class="text-muted-foreground max-w-sm text-xs leading-relaxed">
      PostKit requires FFmpeg and FFprobe before you can inspect, convert, extract audio, or remux
      media. Close this window to quit, or finish setup now.
    </p>
    <Button
      variant="outline"
      onclick={() => {
        dismissed = false;
        open = true;
      }}
    >
      Open setup
    </Button>
  </div>
{:else}
  <Dialog
    bind:open
    onOpenChange={(next) => {
      if (!next) {
        if (ready) onContinue();
        else dismissed = true;
      }
    }}
  >
    <DialogContent
      class="sm:max-w-md"
      showCloseButton={false}
      interactOutsideBehavior="ignore"
      onEscapeKeydown={(e) => {
        if (busy) e.preventDefault();
      }}
    >
      <DialogHeader>
        <DialogTitle>Welcome to PostKit</DialogTitle>
        <DialogDescription class="text-xs leading-relaxed">
          PostKit needs FFmpeg and FFprobe to process media. Download them to any folder you choose
          (so other apps can reuse them too), or point to an existing copy.
        </DialogDescription>
      </DialogHeader>

      <div class="space-y-3">
        <div class="border-border bg-background/60 rounded-lg border p-3">
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0 flex-1">
              <div class="text-foreground text-sm font-medium">FFmpeg</div>
              <p class="text-muted-foreground text-xs">
                Inspects, converts, extracts audio, and remuxes media. Includes ffprobe.
              </p>
            </div>
            {#if ready}
              <span
                class="text-foreground inline-flex shrink-0 items-center gap-1 text-xs font-medium"
              >
                <HugeiconsIcon icon={CheckmarkCircle02Icon} size={15} />
                Ready
              </span>
            {/if}
          </div>

          {#if installing}
            <div class="mt-3 space-y-1.5">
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
              <div class="setup-progress">
                {#if progressPercent !== undefined}
                  <div style={`width:${progressPercent}%`}></div>
                {:else}
                  <div class="setup-progress-indeterminate"></div>
                {/if}
              </div>
            </div>
          {:else if ready && toolchain.ffmpegPath}
            <Hint text={toolchain.ffmpegPath} contentClass="break-all" stripTriggerAttrs>
              {#snippet children(props)}
                <p
                  {...props}
                  class="text-muted-foreground border-border/70 mt-3 truncate border-t pt-2.5 font-mono text-xs"
                >
                  {toolchain.ffmpegPath}
                </p>
              {/snippet}
            </Hint>
          {/if}

          {#if error}
            <p class="text-destructive mt-2.5 text-xs break-words">{error}</p>
          {/if}
        </div>

        {#if !ready}
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Button class="w-full" disabled={busy} onclick={() => void onDownload()}>
              <HugeiconsIcon icon={Download01Icon} size={14} />
              {#if installing}
                Downloading…
              {:else if error}
                Retry download
              {:else}
                Download FFmpeg
              {/if}
            </Button>
            <Button
              variant="outline"
              class="w-full"
              disabled={busy}
              onclick={() => void onUseExisting()}
            >
              <HugeiconsIcon icon={Folder01Icon} size={14} />
              {pickingExisting ? "Checking…" : "Use existing…"}
            </Button>
          </div>
          <p class="text-muted-foreground text-center text-[11px]">
            Download creates an <span class="font-mono">ffmpeg</span> folder in the location you
            choose. For existing installs, select the <span class="font-mono">ffmpeg</span>
            executable (with <span class="font-mono">ffprobe</span> in the same folder).
          </p>
        {/if}
      </div>

      <Button class="w-full" disabled={!ready || busy} onclick={onContinue}>
        Continue to PostKit
      </Button>
    </DialogContent>
  </Dialog>
{/if}

<style>
  .setup-progress {
    position: relative;
    height: 5px;
    border-radius: 999px;
    background: rgb(0 0 0 / 0.1);
    overflow: hidden;
  }

  :global(.dark) .setup-progress {
    background: rgb(255 255 255 / 0.12);
  }

  .setup-progress > div {
    height: 100%;
    background: rgb(0 0 0 / 0.75);
    border-radius: 999px;
    transition: width 0.2s ease;
  }

  :global(.dark) .setup-progress > div {
    background: rgb(255 255 255 / 0.92);
  }

  .setup-progress > div.setup-progress-indeterminate {
    width: 35%;
    animation: setup-indeterminate 1.4s ease-in-out infinite;
  }

  @keyframes setup-indeterminate {
    0% {
      transform: translateX(-110%);
    }
    100% {
      transform: translateX(300%);
    }
  }
</style>
