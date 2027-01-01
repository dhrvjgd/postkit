<script lang="ts">
  import { ArrowUpRight01Icon } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import type { PremiereOutput } from "@postkit/media/rpc";

  import Hint from "#lib/components/Hint.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import {
    premiere,
    sendingToPremiere,
    sendToPremiere,
    usesTimeline,
  } from "#lib/premiere.svelte.js";

  let { result }: { result: PremiereOutput } = $props();
  const pending = $derived(sendingToPremiere(result));
  const target = $derived(premiere.status.project);
</script>

{#if premiere.status.paired}
  <Hint
    text={!target
      ? "Open a project and connect the PostKit panel in Premiere Pro"
      : usesTimeline(result)
        ? `Add to the timeline at the playhead in “${target.name}”`
        : `Import into the ${premiere.destination === "root" ? "root" : "current bin"} of “${target.name}”`}
  >
    {#snippet children(props)}
      <Button
        {...props}
        size="sm"
        variant="outline"
        disabled={pending}
        onclick={(event) => {
          event.stopPropagation();
          void sendToPremiere(result);
        }}
      >
        <HugeiconsIcon icon={ArrowUpRight01Icon} size={13} />
        {pending ? "Sending…" : "Send to Premiere Pro"}
      </Button>
    {/snippet}
  </Hint>
{/if}
