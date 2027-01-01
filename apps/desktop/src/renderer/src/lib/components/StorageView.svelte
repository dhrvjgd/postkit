<script lang="ts">
  import { Delete02Icon, Folder01Icon, Refresh01Icon } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import type {
    StorageRuntimeEntry,
    StorageStatus,
    StoredModelEntry,
    ToolchainSource,
  } from "@postkit/media/rpc";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";

  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import { formatBytes } from "#lib/format.js";
  import { desktopRpc, isDesktopRuntime } from "#lib/rpc.js";

  interface Props {
    busy: boolean;
    isUpdating: boolean;
    onStorageChanged: () => void;
  }

  let { busy, isUpdating, onStorageChanged }: Props = $props();

  let status = $state<StorageStatus | null>(null);
  let loading = $state(false);
  let busyError = $state<string | null>(null);
  let deleteTarget = $state.raw<StoredModelEntry | StorageRuntimeEntry | null>(null);
  let deleting = $state(false);

  const locked = $derived(!isDesktopRuntime || busy || isUpdating || loading || deleting);
  const installedRuntimes = $derived(
    (status?.runtimes ?? []).filter((row) => row.installed || row.sizeBytes > 0),
  );

  function formatSourceLabel(source?: ToolchainSource): string | null {
    if (source === "path") return "System PATH";
    if (source === "env") return "Custom";
    if (source === "managed") return "Managed";
    return null;
  }

  function errorMessage(err: unknown): string {
    return (err instanceof Error ? err.message : String(err)).replace(
      /^Error invoking remote method .*?: Error: /,
      "",
    );
  }

  async function refresh() {
    if (!isDesktopRuntime) return;
    loading = true;
    busyError = null;
    try {
      status = await desktopRpc.getStorageStatus();
    } catch (err) {
      busyError = errorMessage(err);
    } finally {
      loading = false;
    }
  }

  function itemName(entry: StoredModelEntry | StorageRuntimeEntry) {
    return "title" in entry ? entry.title : entry.label;
  }

  async function confirmDelete() {
    const entry = deleteTarget;
    if (!entry || locked) return;
    if ("id" in entry && (!entry.removable || entry.modelCount > 0)) return;
    deleting = true;
    busyError = null;
    try {
      if ("filePath" in entry) {
        status = await desktopRpc.deleteStoredModel({ filePath: entry.filePath });
      } else if (entry.id === "whisper") await desktopRpc.uninstallWhisperBinary();
      else if (entry.id === "bsroformer") await desktopRpc.uninstallBsRoformerBinary();
      else if (entry.id === "crispasr") await desktopRpc.uninstallCrispAsrBinary();
      else return;
      deleteTarget = null;
      toast.success(`Deleted ${itemName(entry)}`);
      if ("id" in entry) await refresh();
      onStorageChanged();
    } catch (err) {
      const msg = errorMessage(err);
      busyError = msg;
      toast.error(msg);
    } finally {
      deleting = false;
    }
  }

  async function reveal(filePath: string) {
    if (!isDesktopRuntime) return;
    try {
      await desktopRpc.revealFile({ filePath });
    } catch {
      // Ignore reveal errors.
    }
  }

  onMount(() => {
    void refresh();
  });
</script>

<div class="flex flex-col gap-5">
  <header class="flex items-start justify-between gap-3">
    <div class="space-y-1">
      <h1 class="text-foreground text-lg font-semibold tracking-tight">Storage</h1>
      <p class="text-muted-foreground text-xs">
        Manage downloaded models and optional runtimes to free disk space.
      </p>
    </div>
    <Button
      variant="outline"
      size="sm"
      disabled={!isDesktopRuntime || loading || deleting}
      onclick={() => void refresh()}
    >
      <HugeiconsIcon icon={Refresh01Icon} size={14} />
      {loading ? "Scanning…" : "Refresh"}
    </Button>
  </header>

  <section class="border-border bg-card grid grid-cols-3 gap-3 rounded-xl border p-4">
    <div class="space-y-0.5">
      <span class="text-muted-foreground text-[11px]">Total used</span>
      <p class="text-foreground text-base font-semibold tabular-nums">
        {status ? formatBytes(status.totalBytes) : "—"}
      </p>
    </div>
    <div class="space-y-0.5">
      <span class="text-muted-foreground text-[11px]">Models</span>
      <p class="text-foreground text-base font-semibold tabular-nums">
        {status ? formatBytes(status.totalModelBytes) : "—"}
      </p>
    </div>
    <div class="space-y-0.5">
      <span class="text-muted-foreground text-[11px]">Runtimes</span>
      <p class="text-foreground text-base font-semibold tabular-nums">
        {status ? formatBytes(status.totalRuntimeBytes) : "—"}
      </p>
    </div>
  </section>

  {#if busyError}
    <p class="text-destructive text-xs break-words">{busyError}</p>
  {/if}

  {#if busy}
    <p class="text-muted-foreground text-xs">
      Finish or cancel active jobs, downloads, or builds before deleting models or runtimes.
    </p>
  {/if}

  <section class="border-border bg-card flex flex-col gap-4 rounded-xl border p-4">
    <h2 class="text-foreground text-sm font-medium">Downloaded models</h2>

    {#if !status && loading}
      <p class="text-muted-foreground text-xs">Scanning model folders…</p>
    {:else if !status || status.models.length === 0}
      <p class="text-muted-foreground text-xs">No downloaded models found.</p>
    {:else}
      <div class="divide-border/70 divide-y">
        {#each status.models as entry (entry.filePath)}
          <div class="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-foreground truncate text-sm font-medium">
                  {entry.label}
                </span>
                <Badge variant="secondary" class="text-[10px] font-normal">
                  {entry.ownerLabel}
                </Badge>
                {#if !entry.known}
                  <Badge variant="outline" class="text-[10px] font-normal text-amber-500">
                    Unlisted
                  </Badge>
                {/if}
              </div>
              <p class="text-muted-foreground truncate text-xs tabular-nums">
                {#if entry.known || entry.label !== entry.fileName}
                  <span class="font-mono">{entry.fileName}</span> ·
                {/if}
                {formatBytes(entry.sizeBytes)}
                {#if entry.isDirectory}
                  · Folder
                {/if}
                {#if !entry.known}
                  · No longer listed in PostKit
                {/if}
              </p>
            </div>
            <div class="flex shrink-0 items-center gap-1">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Show ${entry.label}`}
                disabled={!isDesktopRuntime}
                onclick={() => void reveal(entry.filePath)}
              >
                <HugeiconsIcon icon={Folder01Icon} size={14} />
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={locked}
                onclick={() => (deleteTarget = entry)}
              >
                <HugeiconsIcon icon={Delete02Icon} size={14} />
                {deleting && deleteTarget === entry ? "Deleting…" : "Delete"}
              </Button>
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </section>

  <section class="border-border bg-card flex flex-col gap-4 rounded-xl border p-4">
    <div class="space-y-0.5">
      <h2 class="text-foreground text-sm font-medium">Runtimes</h2>
      <p class="text-muted-foreground text-xs">
        You can delete a runtime downloaded by PostKit once no models depend on it.
      </p>
    </div>

    {#if !status && loading}
      <p class="text-muted-foreground text-xs">Checking runtimes…</p>
    {:else if installedRuntimes.length === 0}
      <p class="text-muted-foreground text-xs">No installed runtimes found.</p>
    {:else}
      <div class="divide-border/70 divide-y">
        {#each installedRuntimes as row (row.id)}
          {const rowSource = $derived(formatSourceLabel(row.source))}
          {const inUse = $derived(row.modelCount > 0)}
          <div class="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0">
            <div class="flex items-center justify-between gap-3">
              <div class="min-w-0 flex-1 space-y-0.5">
                <div class="flex items-center gap-2">
                  <span class="text-foreground text-sm font-medium">{row.title}</span>
                  {#if row.installed && rowSource}
                    <Badge variant="secondary" class="text-[10px] font-normal">{rowSource}</Badge>
                  {/if}
                </div>
                <p class="text-muted-foreground text-xs tabular-nums">
                  {row.subtitle}
                  {#if row.sizeBytes > 0}
                    · {formatBytes(row.sizeBytes)}
                  {/if}
                </p>
              </div>

              {#if row.removable}
                <Button
                  variant="outline"
                  size="sm"
                  class="shrink-0"
                  disabled={locked || inUse}
                  onclick={() => (deleteTarget = row)}
                >
                  <HugeiconsIcon icon={Delete02Icon} size={14} />
                  {deleting && deleteTarget === row ? "Deleting…" : "Delete"}
                </Button>
              {:else if row.source === "managed"}
                <span class="text-muted-foreground shrink-0 text-xs">Managed</span>
              {:else}
                <span class="text-muted-foreground shrink-0 text-xs">
                  {row.source === "env" ? "External path" : "System install"}
                </span>
              {/if}
            </div>

            {#if row.installed && row.removable && inUse}
              <p class="text-muted-foreground text-[11px]">
                {row.modelCount === 1
                  ? "Delete the model that uses this runtime first."
                  : `Delete the ${row.modelCount} models that use this runtime first.`}
              </p>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </section>
</div>

<Dialog.Root
  open={Boolean(deleteTarget)}
  onOpenChange={(open) => {
    if (!open && !deleting) deleteTarget = null;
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
    {#if deleteTarget}
      <Dialog.Header>
        <Dialog.Title>
          Delete {"id" in deleteTarget ? "runtime" : deleteTarget.isDirectory ? "folder" : "model"}?
        </Dialog.Title>
        <Dialog.Description>
          Remove <span class="text-foreground font-medium">{itemName(deleteTarget)}</span>
          ({formatBytes(deleteTarget.sizeBytes)}) from disk.
          {#if "known" in deleteTarget && !deleteTarget.known}
            This file is no longer listed in PostKit and will be permanently deleted.
          {:else}
            You can download it again anytime.
          {/if}
        </Dialog.Description>
      </Dialog.Header>
      <Dialog.Footer>
        <Button variant="outline" disabled={deleting} onclick={() => (deleteTarget = null)}>
          Cancel
        </Button>
        <Button variant="destructive" disabled={locked} onclick={confirmDelete}>
          {deleting ? "Deleting…" : "Delete"}
        </Button>
      </Dialog.Footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>
