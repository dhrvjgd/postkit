<script lang="ts">
  import { AlertCircleIcon, Cancel01Icon, Download01Icon } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import type {
    AppUpdateState,
    InstallProgress,
    PremiereHandoff,
    PremiereProject,
    ToolchainStatus,
    ToolId,
  } from "@postkit/media/rpc";
  import { AlertDialog } from "bits-ui";
  import { ModeWatcher } from "mode-watcher";
  import { onMount, tick } from "svelte";
  import { toast } from "svelte-sonner";

  import DropOverlay from "#lib/components/DropOverlay.svelte";
  import SettingsView from "#lib/components/SettingsView.svelte";
  import SetupDialog from "#lib/components/SetupDialog.svelte";
  import Sidebar from "#lib/components/Sidebar.svelte";
  import StorageView from "#lib/components/StorageView.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { ScrollArea } from "#lib/components/ui/scroll-area/index.js";
  import { Toaster } from "#lib/components/ui/sonner/index.js";
  import * as Tooltip from "#lib/components/ui/tooltip/index.js";
  import { formatBytes } from "#lib/format.js";
  import { premiere } from "#lib/premiere.svelte.js";
  import { desktopRpc, extractDroppedFilePaths, isDesktopRuntime, onRpcMessage } from "#lib/rpc.js";
  import AudioCleanupTool from "#lib/tools/AudioCleanupTool.svelte";
  import HdrToSdrTool from "#lib/tools/HdrToSdrTool.svelte";
  import TranscribeTool from "#lib/tools/TranscribeTool.svelte";
  import VocalSeparatorTool from "#lib/tools/VocalSeparatorTool.svelte";
  import WorkflowTool from "#lib/workflows/WorkflowTool.svelte";

  let activeTool = $state<ToolId>("hdr-to-sdr");
  let storageOpen = $state(false);
  let settingsOpen = $state(false);

  let toolchain = $state<ToolchainStatus | null>(null);
  let lastPickedFolder = $state<string | undefined>(undefined);
  let installProgress = $state<InstallProgress | null>(null);
  let installingToolchain = $state(false);
  let pickingExistingFfmpeg = $state(false);
  let setupError = $state<string | null>(null);
  let showSetupDialog = $state(false);
  let globalError = $state<string | null>(null);

  let updateState = $state<AppUpdateState | null>(null);
  let updateDialogOpen = $state(false);

  let activeJobs = $state<Record<ToolId, boolean>>({
    workflows: false,
    "hdr-to-sdr": false,
    "audio-cleanup": false,
    "vocal-separator": false,
    transcribe: false,
  });
  let toolBusy = $state<Record<ToolId, boolean>>({
    workflows: false,
    "hdr-to-sdr": false,
    "audio-cleanup": false,
    "vocal-separator": false,
    transcribe: false,
  });

  let dragDepth = $state(0);
  const dragging = $derived(dragDepth > 0);

  let workflowTool: WorkflowTool | undefined = $state();
  let hdrTool: HdrToSdrTool | undefined = $state();
  let cleanupTool: AudioCleanupTool | undefined = $state();
  let separatorTool: VocalSeparatorTool | undefined = $state();
  let transcribeTool: TranscribeTool | undefined = $state();

  const toolchainReady = $derived(!isDesktopRuntime || Boolean(toolchain?.ready));
  const anyActiveJob = $derived(Object.values(activeJobs).some(Boolean));
  const anyBusy = $derived(
    anyActiveJob ||
      Object.values(toolBusy).some(Boolean) ||
      installingToolchain ||
      pickingExistingFfmpeg,
  );
  const isUpdating = $derived(
    updateState?.phase === "downloading" || updateState?.phase === "installing",
  );
  const canDismissUpdateDialog = $derived(updateState?.phase === "error");

  function setToolActive(tool: ToolId, running: boolean) {
    if (activeJobs[tool] !== running) {
      activeJobs = { ...activeJobs, [tool]: running };
    }
  }

  function setToolBusy(tool: ToolId, busy: boolean) {
    if (toolBusy[tool] !== busy) {
      toolBusy = { ...toolBusy, [tool]: busy };
    }
  }

  async function refreshToolchain() {
    if (!isDesktopRuntime) return;
    try {
      const next = await desktopRpc.getToolchainStatus();
      toolchain = next;
      if (!next.ready) {
        showSetupDialog = true;
      }
    } catch (err) {
      globalError = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleInstallToolchain() {
    if (!isDesktopRuntime || installingToolchain || pickingExistingFfmpeg) return;
    setupError = null;
    globalError = null;

    let targetDir: string | null = null;
    try {
      targetDir = await desktopRpc.pickToolchainInstallDir(
        lastPickedFolder ? { startingFolder: lastPickedFolder } : undefined,
      );
    } catch (err) {
      setupError = err instanceof Error ? err.message : String(err);
      return;
    }

    if (!targetDir) return;
    lastPickedFolder = targetDir;

    installingToolchain = true;
    const wasReady = Boolean(toolchain?.ready);
    try {
      const next = await desktopRpc.ensureToolchain({ targetDir });
      toolchain = next;
      if (!next.ready) {
        const msg = next.error ?? "FFmpeg setup did not produce a working installation.";
        setupError = msg;
        toast.error(msg);
      } else {
        toast.success(wasReady ? "FFmpeg location updated" : "FFmpeg installed");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setupError = message;
      if (!showSetupDialog && !settingsOpen && !storageOpen) {
        globalError = message;
      }
      toast.error(message);
    } finally {
      installProgress = null;
      installingToolchain = false;
    }
  }

  async function handleUseExistingFfmpeg() {
    if (!isDesktopRuntime || installingToolchain || pickingExistingFfmpeg) return;
    pickingExistingFfmpeg = true;
    setupError = null;
    globalError = null;
    try {
      const result = await desktopRpc.pickExistingFfmpeg(
        lastPickedFolder ? { startingFolder: lastPickedFolder } : undefined,
      );
      if (result.cancelled) return;
      toolchain = result.status;
      if (result.error) {
        setupError = result.error;
        toast.error(result.error);
      } else {
        if (result.status.ffmpegPath) {
          const parent = result.status.ffmpegPath.replace(/[\\/][^\\/]+$/, "");
          if (parent) lastPickedFolder = parent;
        }
        toast.success("FFmpeg location updated");
      }
    } catch (err) {
      setupError = err instanceof Error ? err.message : String(err);
    } finally {
      pickingExistingFfmpeg = false;
    }
  }

  async function dispatchPathsToTool(tool: ToolId, filePaths: string[], project?: PremiereProject) {
    if (filePaths.length === 0) return 0;
    await tick();
    if (tool === "workflows") return (await workflowTool?.enqueuePaths(filePaths)) ?? 0;
    const target =
      tool === "hdr-to-sdr"
        ? hdrTool
        : tool === "audio-cleanup"
          ? cleanupTool
          : tool === "vocal-separator"
            ? separatorTool
            : transcribeTool;
    return (await target?.enqueuePaths(filePaths, project)) ?? 0;
  }

  async function handleHandoff(tool: ToolId, filePaths: string[], project?: PremiereProject) {
    activeTool = tool;
    const count = await dispatchPathsToTool(tool, filePaths, project);
    if (count === 0 && filePaths.length > 0) {
      toast.warning(
        activeJobs[tool] || toolBusy[tool] || isUpdating
          ? "Target tool is busy. Wait for the current operation to finish."
          : "Could not add file(s) to the target tool.",
      );
    }
    return count;
  }

  async function receivePremiere({ id, tool, filePaths, project }: PremiereHandoff) {
    let count = 0;
    let error: string | undefined;
    try {
      if (!toolchain) await refreshToolchain();
      if (!toolchainReady) throw new Error("Finish FFmpeg setup in PostKit, then send again.");
      if (isUpdating || activeJobs[tool] || toolBusy[tool])
        throw new Error("PostKit is busy. Wait for the current job or update to finish.");
      globalError = null;
      settingsOpen = false;
      storageOpen = false;
      activeTool = tool;
      count = await dispatchPathsToTool(tool, filePaths, project);
      if (!count)
        error =
          "No new clips added. Check the PostKit queue for duplicates, busy tools or unsupported media.";
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    await desktopRpc.finishPremiereHandoff({ id, count, error });
  }

  function hasDraggedFiles(event: DragEvent): boolean {
    const types = event.dataTransfer?.types;
    if (!types) return false;
    return Array.from(types).some((t) => t === "Files" || t === "text/uri-list");
  }

  function handleWindowDragEnter(event: DragEvent) {
    if (!hasDraggedFiles(event)) return;
    if (settingsOpen || storageOpen) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    dragDepth += 1;
  }

  function handleWindowDragOver(event: DragEvent) {
    if (!hasDraggedFiles(event)) return;
    if (settingsOpen || storageOpen) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  }

  function handleWindowDragLeave(event: DragEvent) {
    if (!hasDraggedFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
  }

  async function handleWindowDrop(event: DragEvent) {
    const hadFiles = hasDraggedFiles(event) || (event.dataTransfer?.files?.length ?? 0) > 0;
    if (!hadFiles) return;
    event.preventDefault();
    dragDepth = 0;

    if (settingsOpen || storageOpen) return;
    if (!isDesktopRuntime) return;
    if (isUpdating) {
      globalError = "Wait for the update to finish before dropping files.";
      return;
    }
    if (!toolchainReady) {
      globalError = "Set up FFmpeg first before adding files.";
      return;
    }

    const filePaths = extractDroppedFilePaths(event);
    if (filePaths.length === 0) {
      globalError = "Could not read dropped file path. Click the drop zone to pick files.";
      return;
    }

    globalError = null;
    await dispatchPathsToTool(activeTool, filePaths);
  }

  async function refreshUpdateState() {
    if (!isDesktopRuntime) return;
    try {
      const state = await desktopRpc.getUpdateState();
      updateState = state;
      if (state.phase === "downloading" || state.phase === "installing") {
        updateDialogOpen = true;
      }
    } catch {
      // Ignore background update check errors.
    }
  }

  async function handleStartUpdate() {
    if (!isDesktopRuntime || anyBusy || isUpdating) return;
    updateDialogOpen = true;
    try {
      const next = await desktopRpc.downloadAndInstallUpdate();
      updateState = next;
      if (next.phase !== "downloading" && next.phase !== "installing" && next.phase !== "error") {
        updateDialogOpen = false;
      }
    } catch (err) {
      updateState = {
        configured: updateState?.configured ?? true,
        currentVersion: updateState?.currentVersion ?? "",
        phase: "error",
        availableVersion: updateState?.availableVersion,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  onMount(() => {
    void refreshToolchain();
    void refreshUpdateState();
    if (isDesktopRuntime) {
      void desktopRpc
        .getPremiereStatus()
        .then((status) => {
          premiere.status = status;
        })
        .catch(() => {
          // Ignore startup Premiere status errors.
        });
    }

    window.addEventListener("dragenter", handleWindowDragEnter);
    window.addEventListener("dragover", handleWindowDragOver);
    window.addEventListener("dragleave", handleWindowDragLeave);
    window.addEventListener("drop", handleWindowDrop);

    const unsubs = [
      onRpcMessage("premiereStatus", (status) => {
        premiere.status = status;
      }),
      onRpcMessage("premiereHandoff", (handoff) => void receivePremiere(handoff)),
      onRpcMessage("toolchainProgress", (p) => {
        installProgress = p;
      }),
      onRpcMessage("appUpdateState", (nextState) => {
        updateState = nextState;
        if (nextState.phase === "downloading" || nextState.phase === "installing") {
          updateDialogOpen = true;
        }
      }),
    ];

    return () => {
      window.removeEventListener("dragenter", handleWindowDragEnter);
      window.removeEventListener("dragover", handleWindowDragOver);
      window.removeEventListener("dragleave", handleWindowDragLeave);
      window.removeEventListener("drop", handleWindowDrop);
      for (const unsub of unsubs) unsub();
    };
  });
</script>

<ModeWatcher defaultMode="dark" />
<Toaster />

<Tooltip.Provider delayDuration={150}>
  <div class="bg-background text-foreground flex h-screen w-full overflow-hidden">
    <Sidebar
      {activeTool}
      {activeJobs}
      {storageOpen}
      {settingsOpen}
      onSelect={(tool) => {
        activeTool = tool;
        storageOpen = false;
        settingsOpen = false;
      }}
      onOpenStorage={() => {
        storageOpen = true;
        settingsOpen = false;
      }}
      onOpenSettings={() => {
        setupError = null;
        storageOpen = false;
        settingsOpen = true;
      }}
    />

    <main class="flex min-h-0 min-w-0 flex-1 flex-col">
      <ScrollArea class="min-h-0 flex-1">
        <div class="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-4 px-6 py-6">
          {#if updateState && (updateState.phase === "available" || updateState.phase === "downloading" || updateState.phase === "installing")}
            <div
              class="border-border bg-card flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5"
            >
              <div class="min-w-0">
                <p class="text-foreground text-xs font-medium">
                  Update available{updateState.availableVersion
                    ? ` · v${updateState.availableVersion}`
                    : ""}
                </p>
                <p class="text-muted-foreground text-xs">A new version of PostKit is ready.</p>
              </div>
              <Button disabled={anyBusy || isUpdating} onclick={handleStartUpdate}>
                <HugeiconsIcon icon={Download01Icon} size={14} />
                {isUpdating ? "Updating..." : "Update"}
              </Button>
            </div>
          {/if}

          {#if !isDesktopRuntime}
            <div
              class="border-border bg-card text-muted-foreground flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-xs"
            >
              <HugeiconsIcon icon={AlertCircleIcon} size={15} />
              <span
                >Previewing outside the desktop app. File dialogs and media engines run inside
                Electron.</span
              >
            </div>
          {/if}

          {#if installProgress && toolchainReady && !settingsOpen && !storageOpen}
            <div class="border-border bg-card rounded-lg border p-3.5">
              <div class="flex items-center justify-between text-xs">
                <span class="font-medium">{installProgress.message}</span>
                {#if installProgress.percent !== undefined}
                  <span class="text-muted-foreground tabular-nums">{installProgress.percent}%</span>
                {/if}
              </div>
              <div class="bg-secondary mt-2 h-1.5 w-full overflow-hidden rounded-full">
                {#if installProgress.percent !== undefined}
                  <div
                    class="bg-primary h-full transition-all duration-150"
                    style:width={`${installProgress.percent}%`}
                  ></div>
                {:else}
                  <div class="bg-primary h-full w-1/3 animate-pulse rounded-full"></div>
                {/if}
              </div>
            </div>
          {/if}

          {#if globalError}
            <div
              class="border-destructive/40 bg-destructive/10 text-destructive flex items-start gap-2.5 rounded-lg border p-3 text-xs"
            >
              <HugeiconsIcon icon={AlertCircleIcon} size={15} class="mt-0.5 shrink-0" />
              <p class="min-w-0 flex-1 break-words">{globalError}</p>
              <button
                type="button"
                aria-label="Dismiss error"
                class="cursor-pointer opacity-70 hover:opacity-100"
                onclick={() => (globalError = null)}
              >
                <HugeiconsIcon icon={Cancel01Icon} size={14} />
              </button>
            </div>
          {/if}

          <!-- Keep all tools mounted so switching tabs preserves queues and running progress -->
          <div class={!settingsOpen && !storageOpen && activeTool === "workflows" ? "" : "hidden"}>
            <WorkflowTool
              bind:this={workflowTool}
              {toolchain}
              {toolchainReady}
              {isUpdating}
              cleanup={cleanupTool?.modelStatus()}
              transcribe={transcribeTool?.modelStatus()}
              separator={separatorTool?.modelStatus()}
              onInstallToolchain={handleInstallToolchain}
              onActiveJobChange={(running) => setToolActive("workflows", running)}
              onSetup={(tool) => {
                if (tool === "premiere") {
                  storageOpen = false;
                  settingsOpen = true;
                } else if (tool === "fusealign") {
                  storageOpen = false;
                  activeTool = "transcribe";
                  transcribeTool?.openAlignerSetup();
                } else {
                  storageOpen = false;
                  activeTool = tool;
                }
              }}
            />
          </div>

          <div class={!settingsOpen && !storageOpen && activeTool === "hdr-to-sdr" ? "" : "hidden"}>
            <HdrToSdrTool
              bind:this={hdrTool}
              {toolchain}
              {toolchainReady}
              {installProgress}
              {installingToolchain}
              {isUpdating}
              onInstallToolchain={handleInstallToolchain}
              onActiveJobChange={(running) => setToolActive("hdr-to-sdr", running)}
              onHandoff={handleHandoff}
            />
          </div>

          <div
            class={!settingsOpen && !storageOpen && activeTool === "audio-cleanup" ? "" : "hidden"}
          >
            <AudioCleanupTool
              bind:this={cleanupTool}
              {toolchain}
              {toolchainReady}
              {isUpdating}
              onInstallToolchain={handleInstallToolchain}
              onActiveJobChange={(running) => setToolActive("audio-cleanup", running)}
              onBusyChange={(busy) => setToolBusy("audio-cleanup", busy)}
              onHandoff={handleHandoff}
            />
          </div>

          <div
            class={!settingsOpen && !storageOpen && activeTool === "vocal-separator"
              ? ""
              : "hidden"}
          >
            <VocalSeparatorTool
              bind:this={separatorTool}
              {toolchain}
              {toolchainReady}
              {isUpdating}
              onInstallToolchain={handleInstallToolchain}
              onActiveJobChange={(running) => setToolActive("vocal-separator", running)}
              onBusyChange={(busy) => setToolBusy("vocal-separator", busy)}
              onHandoff={handleHandoff}
            />
          </div>

          <div class={!settingsOpen && !storageOpen && activeTool === "transcribe" ? "" : "hidden"}>
            <TranscribeTool
              bind:this={transcribeTool}
              {toolchain}
              {toolchainReady}
              {isUpdating}
              onInstallToolchain={handleInstallToolchain}
              onActiveJobChange={(running) => setToolActive("transcribe", running)}
              onBusyChange={(busy) => setToolBusy("transcribe", busy)}
            />
          </div>

          {#if storageOpen}
            <StorageView
              busy={anyBusy}
              {isUpdating}
              onStorageChanged={() => {
                void cleanupTool?.refreshStatus();
                void separatorTool?.refreshStatus();
                void transcribeTool?.refreshStatus();
              }}
            />
          {/if}

          {#if settingsOpen}
            <SettingsView
              {toolchain}
              {installProgress}
              installing={installingToolchain}
              pickingExisting={pickingExistingFfmpeg}
              busy={anyBusy}
              {isUpdating}
              error={setupError}
              onDownload={handleInstallToolchain}
              onUseExisting={handleUseExistingFfmpeg}
            />
          {/if}
        </div>
      </ScrollArea>
    </main>
  </div>
</Tooltip.Provider>

<DropOverlay visible={dragging} {activeTool} />

{#if isDesktopRuntime && toolchain !== null && (showSetupDialog || !toolchain.ready)}
  <SetupDialog
    {toolchain}
    {installProgress}
    installing={installingToolchain}
    pickingExisting={pickingExistingFfmpeg}
    error={setupError}
    onDownload={handleInstallToolchain}
    onUseExisting={handleUseExistingFfmpeg}
    onContinue={() => {
      if (toolchain?.ready) {
        showSetupDialog = false;
        setupError = null;
        globalError = null;
      }
    }}
  />
{/if}

<AlertDialog.Root
  open={updateDialogOpen}
  onOpenChange={(next) => {
    if (!next && !canDismissUpdateDialog) return;
    updateDialogOpen = next;
  }}
>
  <AlertDialog.Portal>
    <AlertDialog.Overlay
      class="bg-background/80 data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 fixed inset-0 z-50 backdrop-blur-xs"
    />
    <AlertDialog.Content
      interactOutsideBehavior="ignore"
      onEscapeKeydown={(e) => {
        if (!canDismissUpdateDialog) e.preventDefault();
      }}
      onInteractOutside={(e) => {
        if (!canDismissUpdateDialog) e.preventDefault();
      }}
      class="border-border bg-card text-card-foreground data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 fixed top-1/2 left-1/2 z-50 flex w-full max-w-sm -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-xl border p-5 shadow-lg outline-none"
    >
      <div class="flex flex-col gap-1">
        <AlertDialog.Title class="text-foreground text-sm font-semibold">
          {#if updateState?.phase === "error"}
            Update Failed
          {:else if updateState?.phase === "installing"}
            Restarting PostKit...
          {:else}
            Downloading Update{updateState?.availableVersion
              ? ` · v${updateState.availableVersion}`
              : ""}
          {/if}
        </AlertDialog.Title>
        <AlertDialog.Description class="text-muted-foreground text-xs">
          {#if updateState?.phase === "error"}
            {updateState.error ?? "Could not download or apply the update."}
          {:else if updateState?.phase === "installing"}
            {updateState.message ?? "Installing update and restarting automatically..."}
          {:else}
            {updateState?.message ??
              "Downloading update package... PostKit will restart automatically once complete."}
          {/if}
        </AlertDialog.Description>
      </div>

      {#if updateState?.phase !== "error"}
        {const hasPercent = $derived(updateState?.percent !== undefined)}
        {const pct = $derived(Math.min(100, Math.max(0, updateState?.percent ?? 0)))}
        <div class="flex flex-col gap-2">
          <div class="bg-secondary h-1.5 w-full overflow-hidden rounded-full">
            {#if hasPercent || updateState?.phase === "installing"}
              <div
                class="bg-primary h-full transition-all duration-150"
                style:width={`${updateState?.phase === "installing" ? 100 : pct}%`}
              ></div>
            {:else}
              <div class="bg-primary h-full w-1/3 animate-pulse rounded-full"></div>
            {/if}
          </div>
          <div class="text-muted-foreground flex items-center justify-between text-xs tabular-nums">
            <span>
              {#if updateState?.bytesDownloaded !== undefined && updateState?.totalBytes}
                {formatBytes(updateState.bytesDownloaded)} / {formatBytes(updateState.totalBytes)}
              {:else if updateState?.phase === "installing"}
                Applying update...
              {:else}
                Downloading...
              {/if}
            </span>
            {#if hasPercent || updateState?.phase === "installing"}
              <span class="text-foreground font-medium">
                {(updateState?.phase === "installing" ? 100 : pct).toFixed(1)}%
              </span>
            {/if}
          </div>
        </div>
      {:else}
        <div class="flex items-center justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            onclick={() => {
              updateDialogOpen = false;
              if (updateState) {
                updateState = { ...updateState, phase: "available", error: undefined };
              }
            }}
          >
            Close
          </Button>
          <Button size="sm" onclick={handleStartUpdate}>Retry</Button>
        </div>
      {/if}
    </AlertDialog.Content>
  </AlertDialog.Portal>
</AlertDialog.Root>
