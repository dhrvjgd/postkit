<script lang="ts">
  import { Copy01Icon, Download01Icon } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import type { PremiereReleaseInfo } from "@postkit/media/rpc";
  import { toast } from "svelte-sonner";

  import Hint from "#lib/components/Hint.svelte";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { type AutoSend, premiere, setPremiereOptions } from "#lib/premiere.svelte.js";
  import { desktopRpc } from "#lib/rpc.js";

  const modes: Record<AutoSend, string> = {
    off: "Manual only",
    premiere: "Jobs from Premiere Pro",
    all: "All jobs",
  };
  const status = $derived(premiere.status);
  const enabled = $derived(status.enabled && !status.error);
  let release = $state<PremiereReleaseInfo>();
  let checking = $state(false);
  let installing = $state(false);
  let busy = $state(false);
  let error = $state("");
  const comparison = $derived(
    release?.version && status.pluginVersion
      ? release.version.localeCompare(status.pluginVersion, "en", { numeric: true })
      : null,
  );

  function errorMessage(err: unknown) {
    return err instanceof Error
      ? err.message.replace(/^Error invoking remote method .*?: Error: /, "")
      : String(err);
  }

  async function checkRelease(force: boolean) {
    checking = true;
    error = "";
    try {
      release = await desktopRpc.checkPremiereRelease({ force });
    } catch (err) {
      release = { version: null, error: errorMessage(err) };
    } finally {
      checking = false;
    }
  }

  $effect(() => {
    if (enabled) void checkRelease(false);
  });

  async function perform(action: "enable" | "disable" | "install" | "copy") {
    busy = true;
    error = "";
    try {
      if (action === "install") {
        if (!release?.version) return;
        installing = true;
        await desktopRpc.openPremiereInstaller({ version: release.version });
        toast.success("Confirm installation in Creative Cloud, then reopen the PostKit panel.");
      } else if (action === "copy") {
        await desktopRpc.copyPremiereKey();
        toast.success("Pairing key copied. Paste it in the PostKit panel in Premiere Pro.");
      } else {
        premiere.status = await desktopRpc.setPremiereEnabled({ enabled: action === "enable" });
        if (action === "disable") setPremiereOptions({ autoSend: "off" });
      }
    } catch (err) {
      error = errorMessage(err);
    } finally {
      installing = false;
      busy = false;
    }
  }
</script>

<section class="border-border bg-card flex flex-col gap-4 rounded-xl border p-4">
  <div class="flex items-start justify-between gap-3">
    <div class="min-w-0 space-y-1">
      <div class="flex flex-wrap items-center gap-2">
        <h2 class="text-foreground text-sm font-medium">Premiere Pro</h2>
        {#if status.enabled}
          <Badge variant="secondary" class="gap-1.5 text-[10px] font-normal">
            <span
              class="size-1.5 rounded-full {status.connected
                ? 'bg-emerald-500'
                : 'bg-muted-foreground'}"
            ></span>
            {status.connected ? "Connected" : status.paired ? "Offline" : "Waiting for panel"}
          </Badge>
        {/if}
      </div>
      <p class="text-muted-foreground text-xs">
        Use PostKit in Premiere Pro to transcribe clips, separate audio stems, and convert HDR
        footage to SDR.
      </p>
    </div>
    <Hint
      text={status.enabled
        ? "Disable the connection and revoke the pairing key"
        : "Enable the local connection"}
    >
      {#snippet children(props)}
        <Button
          {...props}
          variant={status.enabled ? "ghost" : "outline"}
          size="sm"
          disabled={busy}
          onclick={() => perform(status.enabled ? "disable" : "enable")}
        >
          {status.enabled ? "Disable" : "Enable"}
        </Button>
      {/snippet}
    </Hint>
  </div>

  {#if error || status.error}
    <p role="alert" class="text-destructive text-xs break-words">{error || status.error}</p>
  {/if}

  {#if enabled}
    <div class="border-border bg-background/60 space-y-2 rounded-lg border px-3 py-2.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="space-y-0.5 text-xs" aria-live="polite">
          <p class="font-medium">
            {status.pluginVersion
              ? `${status.connected ? "Plugin" : "Last connected"} v${status.pluginVersion}`
              : "PostKit plugin"}
          </p>
          <p class="text-muted-foreground">
            {#if checking}
              Checking for updates…
            {:else if release?.version}
              {#if release.cached}
                Cached installer · v{release.version}
              {:else if comparison === 0}
                Up to date
              {:else if comparison !== null && comparison < 0}
                Newer than the latest compatible release
              {:else}
                v{release.version} available
              {/if}
            {/if}
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            disabled={busy || checking}
            onclick={() => checkRelease(true)}
          >
            Check for updates
          </Button>
          {#if release?.version && (comparison === null || comparison >= 0)}
            <Button
              variant={comparison === 0 ? "outline" : "default"}
              size="sm"
              disabled={busy || checking}
              onclick={() => perform("install")}
            >
              <HugeiconsIcon icon={Download01Icon} size={14} />
              {installing
                ? "Preparing…"
                : comparison === null
                  ? "Install plugin"
                  : comparison > 0
                    ? "Update plugin"
                    : "Reinstall"}
            </Button>
          {/if}
        </div>
      </div>
      {#if !checking && release?.error}
        <p class="text-muted-foreground text-xs" role="status">{release.error}</p>
      {/if}
    </div>
    {#if !status.connected}
      <div class="space-y-2.5">
        <p class="text-muted-foreground text-xs leading-relaxed">
          {#if !status.paired}Confirm installation in Creative Cloud Desktop.{/if}
          In Premiere Pro 25.6 or later, open
          <span class="text-foreground">Window → UXP Plugins → PostKit</span> and paste your pairing key
          if prompted.
        </p>
        <Button variant="outline" size="sm" disabled={busy} onclick={() => perform("copy")}>
          <HugeiconsIcon icon={Copy01Icon} size={14} /> Copy pairing key
        </Button>
      </div>
    {:else}
      <Hint text={status.project?.name} stripTriggerAttrs>
        {#snippet children(props)}
          <p {...props} class="text-muted-foreground truncate text-xs">
            {#if status.project}
              Active project
              <span class="text-foreground ml-1 font-medium">{status.project.name}</span>
            {:else}
              Open a project in Premiere Pro to receive files.
            {/if}
          </p>
        {/snippet}
      </Hint>
    {/if}

    <div class="border-border/70 space-y-2 border-t pt-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-xs font-medium">Send on completion</span>
        <Select.Root
          type="single"
          value={premiere.autoSend}
          onValueChange={(value) => {
            if (value === "off" || value === "premiere" || value === "all")
              setPremiereOptions({ autoSend: value });
          }}
        >
          <Select.Trigger size="sm" class="w-48 text-xs" aria-label="Send on completion">
            {modes[premiere.autoSend]}
          </Select.Trigger>
          <Select.Content>
            {#each Object.entries(modes) as [value, label]}
              <Select.Item {value} {label} class="text-xs" />
            {/each}
          </Select.Content>
        </Select.Root>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-xs font-medium">Import destination</span>
        <Select.Root
          type="single"
          value={premiere.timeline ? "timeline" : "project"}
          onValueChange={(value) => {
            if (value === "project" || value === "timeline")
              setPremiereOptions({ timeline: value === "timeline" });
          }}
        >
          <Select.Trigger size="sm" class="w-48 text-xs" aria-label="Import destination">
            {premiere.timeline ? "Timeline" : "Project panel"}
          </Select.Trigger>
          <Select.Content>
            <Select.Item value="project" label="Project panel" class="text-xs" />
            <Select.Item value="timeline" label="Timeline" class="text-xs" />
          </Select.Content>
        </Select.Root>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-xs font-medium">Import bin</span>
        <Select.Root
          type="single"
          value={premiere.destination}
          onValueChange={(value) => {
            if (value === "root" || value === "current-bin")
              setPremiereOptions({ destination: value });
          }}
        >
          <Select.Trigger size="sm" class="w-48 text-xs" aria-label="Import bin">
            {premiere.destination === "root" ? "Project root" : "Current import bin"}
          </Select.Trigger>
          <Select.Content>
            <Select.Item value="root" label="Project root" class="text-xs" />
            <Select.Item value="current-bin" label="Current import bin" class="text-xs" />
          </Select.Content>
        </Select.Root>
      </div>
      <p class="text-muted-foreground text-xs leading-relaxed" aria-live="polite">
        <span class="text-foreground font-medium">Note:</span>
        {#if premiere.timeline}
          {#if status.connected && !status.supportsTimeline}
            Update the PostKit plugin to use the timeline.
          {:else}
            Premiere adds audio and video to new tracks at the playhead in the active sequence.
          {/if}
          Drag SRT captions from the Project panel onto the timeline.
        {:else if premiere.autoSend === "off"}
          Choose “Send to Premiere Pro” on a finished result to add it to the selected bin.
          Transcripts appear as SRT captions.
        {:else}
          To receive results automatically, keep the Premiere project you started from active.
          {premiere.autoSend === "all"
            ? "Other results go to the active project."
            : "Send other results manually."}
        {/if}
      </p>
    </div>
  {/if}
</section>
