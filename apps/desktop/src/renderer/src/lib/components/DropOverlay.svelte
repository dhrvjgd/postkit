<script lang="ts">
  import { Add01Icon } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import type { ToolId } from "@postkit/media/rpc";

  const TOOL_DROP_LABEL: Record<ToolId, { title: string; hint: string }> = {
    workflows: {
      title: "Add files to your workflow",
      hint: "Drop audio or video to use local files",
    },
    "hdr-to-sdr": {
      title: "Drop videos to convert",
      hint: "HDR or SDR video files for tone mapping",
    },
    "audio-cleanup": {
      title: "Drop audio or video to clean up",
      hint: "Extracts audio automatically for video files",
    },
    "vocal-separator": {
      title: "Drop audio or video to separate",
      hint: "Extracts audio automatically for video files",
    },
    transcribe: {
      title: "Drop audio or video to transcribe",
      hint: "Reads audio track only, never video frames or subtitles",
    },
  };

  interface Props {
    visible: boolean;
    activeTool: ToolId;
  }

  let { visible, activeTool }: Props = $props();
  const copy = $derived(TOOL_DROP_LABEL[activeTool]);
</script>

{#if visible}
  <div
    class="bg-background/80 pointer-events-none fixed inset-0 z-50 flex items-center justify-center p-6 backdrop-blur-xs"
    aria-hidden="true"
  >
    <div
      class="border-primary bg-card/90 flex w-full max-w-md flex-col items-center justify-center gap-2.5 rounded-2xl border-2 border-dashed px-8 py-12 text-center shadow-xl"
    >
      <div
        class="border-primary/40 bg-primary/10 text-primary flex size-12 items-center justify-center rounded-full border"
      >
        <HugeiconsIcon icon={Add01Icon} size={22} />
      </div>
      <p class="text-foreground text-sm font-semibold">{copy.title}</p>
      <p class="text-muted-foreground text-xs">{copy.hint}</p>
    </div>
  </div>
{/if}
