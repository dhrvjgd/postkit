<script lang="ts">
  import {
    AudioWave01Icon,
    Film01Icon,
    Mic01Icon,
    Settings01Icon,
  } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/svelte";
  import type { ToolId } from "@postkit/media/rpc";

  import { ScrollArea } from "#lib/components/ui/scroll-area/index.js";
  import { cn } from "#lib/utils.js";

  import faviconUrl from "../../assets/favicon.svg";

  interface ToolEntry {
    id: ToolId;
    label: string;
    group: string;
    icon: IconSvgElement;
    hint: string;
  }

  const TOOL_GROUPS: Array<{ label: string; items: ToolEntry[] }> = [
    {
      label: "Video",
      items: [
        {
          id: "hdr-to-sdr",
          label: "HDR to SDR",
          group: "Video",
          icon: Film01Icon,
          hint: "Tone map",
        },
      ],
    },
    {
      label: "Audio",
      items: [
        {
          id: "vocal-separator",
          label: "Stem Separator",
          group: "Audio",
          icon: AudioWave01Icon,
          hint: "BSRoformer.cpp",
        },
        {
          id: "transcribe",
          label: "Transcribe",
          group: "Audio",
          icon: Mic01Icon,
          hint: "whisper.cpp",
        },
      ],
    },
  ];

  interface Props {
    activeTool: ToolId;
    activeJobs: Record<ToolId, boolean>;
    settingsOpen: boolean;
    onSelect: (tool: ToolId) => void;
    onOpenSettings: () => void;
  }

  let { activeTool, activeJobs, settingsOpen, onSelect, onOpenSettings }: Props = $props();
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
          <span
            class="text-muted-foreground/80 px-2 pb-0.5 text-[10px] font-medium tracking-wider uppercase"
          >
            {group.label}
          </span>
          {#each group.items as item (item.id)}
            {const selected = $derived(!settingsOpen && activeTool === item.id)}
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
                <span
                  class="size-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500"
                  title="Running"
                ></span>
              {/if}
            </button>
          {/each}
        </div>
      {/each}
    </nav>
  </ScrollArea>

  <div class="border-sidebar-border/60 border-t p-2">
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
