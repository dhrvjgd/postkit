<script lang="ts">
  import {
    AiMicIcon,
    HardDriveIcon,
    Hdr01Icon,
    KeyframesMultipleRemoveIcon,
    Settings01Icon,
    SpeachToTextIcon,
    WorkflowIcon,
  } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/svelte";
  import type { ToolId } from "@postkit/media/rpc";

  import Hint from "#lib/components/Hint.svelte";
  import { ScrollArea } from "#lib/components/ui/scroll-area/index.js";
  import { cn } from "#lib/utils.js";

  import faviconUrl from "../../assets/favicon.svg";

  interface ToolEntry {
    id: ToolId;
    label: string;
    icon: IconSvgElement;
  }

  const TOOL_GROUPS: Array<{ label: string; items: ToolEntry[] }> = [
    {
      label: "",
      items: [
        {
          id: "workflows",
          label: "Workflows",
          icon: WorkflowIcon,
        },
      ],
    },
    {
      label: "Video",
      items: [
        {
          id: "hdr-to-sdr",
          label: "HDR to SDR",
          icon: Hdr01Icon,
        },
      ],
    },
    {
      label: "Audio",
      items: [
        {
          id: "audio-cleanup",
          label: "Audio Cleanup",
          icon: AiMicIcon,
        },
        {
          id: "vocal-separator",
          label: "Stem Separator",
          icon: KeyframesMultipleRemoveIcon,
        },
        {
          id: "transcribe",
          label: "Transcribe",
          icon: SpeachToTextIcon,
        },
      ],
    },
  ];

  interface Props {
    activeTool: ToolId;
    activeJobs: Record<ToolId, boolean>;
    storageOpen: boolean;
    settingsOpen: boolean;
    onSelect: (tool: ToolId) => void;
    onOpenStorage: () => void;
    onOpenSettings: () => void;
  }

  let {
    activeTool,
    activeJobs,
    storageOpen,
    settingsOpen,
    onSelect,
    onOpenStorage,
    onOpenSettings,
  }: Props = $props();
</script>

<aside
  class="border-sidebar-border bg-sidebar text-sidebar-foreground my-3 ml-3 flex min-h-0 w-52 shrink-0 flex-col overflow-hidden rounded-xl border select-none"
>
  <div class="border-sidebar-border/60 flex h-14 items-center gap-2 border-b px-3.5">
    <img src={faviconUrl} alt="PostKit logo" class="size-6 shrink-0" />
    <span class="truncate text-sm font-semibold tracking-tight">PostKit</span>
  </div>

  <ScrollArea class="min-h-0 flex-1">
    <nav class="flex flex-col gap-4 px-2 py-3" aria-label="Tools">
      {#each TOOL_GROUPS as group (group.label)}
        <div class="flex flex-col gap-1">
          {#if group.label}
            <span
              class="text-muted-foreground/80 px-2 pb-0.5 text-[10px] font-medium tracking-wider uppercase"
            >
              {group.label}
            </span>
          {/if}
          {#each group.items as item (item.id)}
            {const selected = $derived(!storageOpen && !settingsOpen && activeTool === item.id)}
            {const running = $derived(Boolean(activeJobs[item.id]))}
            <button
              type="button"
              class={cn(
                "group relative flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                selected
                  ? "bg-sidebar-accent text-foreground font-medium"
                  : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
              )}
              aria-current={selected ? "page" : undefined}
              onclick={() => onSelect(item.id)}
            >
              <HugeiconsIcon icon={item.icon} size={16} class="shrink-0" />
              <span class="min-w-0 flex-1 truncate">{item.label}</span>
              {#if running}
                <Hint text="Running" side="right" stripTriggerAttrs>
                  {#snippet children(props)}
                    <span
                      {...props}
                      class="size-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500"
                    ></span>
                  {/snippet}
                </Hint>
              {/if}
            </button>
          {/each}
        </div>
      {/each}
    </nav>
  </ScrollArea>

  <div class="border-sidebar-border/60 flex flex-col gap-1 border-t p-2">
    <button
      type="button"
      class={cn(
        "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
        storageOpen
          ? "bg-sidebar-accent text-foreground font-medium"
          : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
      )}
      aria-current={storageOpen ? "page" : undefined}
      onclick={onOpenStorage}
    >
      <HugeiconsIcon icon={HardDriveIcon} size={16} class="shrink-0" />
      <span class="min-w-0 flex-1 truncate">Storage</span>
    </button>
    <button
      type="button"
      class={cn(
        "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
        settingsOpen
          ? "bg-sidebar-accent text-foreground font-medium"
          : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
      )}
      aria-current={settingsOpen ? "page" : undefined}
      onclick={onOpenSettings}
    >
      <HugeiconsIcon icon={Settings01Icon} size={16} class="shrink-0" />
      <span class="min-w-0 flex-1 truncate">Settings</span>
    </button>
  </div>
</aside>
