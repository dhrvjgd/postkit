<script lang="ts">
  import type { Snippet } from "svelte";

  import * as Tooltip from "#lib/components/ui/tooltip/index.js";

  let {
    text,
    side = "top",
    disabled = false,
    stripTriggerAttrs = false,
    contentClass,
    children,
  }: {
    text?: string | null;
    side?: "top" | "bottom" | "left" | "right";
    disabled?: boolean;
    stripTriggerAttrs?: boolean;
    contentClass?: string;
    children: Snippet<[Record<string, unknown>]>;
  } = $props();

  const active = $derived(Boolean(text) && !disabled);
</script>

{#if active}
  <Tooltip.Root>
    <Tooltip.Trigger>
      {#snippet child({ props })}
        {const triggerProps = $derived.by(() => {
          if (!stripTriggerAttrs) return props;
          const { type: _type, tabindex: _tabindex, ...rest } = props;
          return rest;
        })}
        {@render children(triggerProps)}
      {/snippet}
    </Tooltip.Trigger>
    <Tooltip.Content {side} class={contentClass}>{text}</Tooltip.Content>
  </Tooltip.Root>
{:else}
  {@render children({})}
{/if}
