<script lang="ts">
  import { FileVideoCameraIcon } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/svelte";
  import type { Snippet } from "svelte";

  import Hint from "#lib/components/Hint.svelte";
  import { Badge, type BadgeVariant } from "#lib/components/ui/badge/index.js";
  import * as Item from "#lib/components/ui/item/index.js";
  import { cn } from "#lib/utils.js";

  interface Props {
    title: string;
    badge?: string;
    badgeVariant?: BadgeVariant;
    description?: string;
    icon?: IconSvgElement;
    class?: string;
    actions?: Snippet;
    footer?: Snippet;
  }

  let {
    title,
    badge,
    badgeVariant = "secondary",
    description,
    icon = FileVideoCameraIcon,
    class: className,
    actions,
    footer,
  }: Props = $props();
</script>

<Item.Root
  variant="outline"
  size="xs"
  data-slot="attachment"
  class={cn("bg-card gap-x-2 gap-y-1.5 rounded-xl px-2.5 py-2", className)}
>
  <Item.Media class="text-muted-foreground ml-0.5 translate-y-0 self-center">
    <HugeiconsIcon {icon} size={18} />
  </Item.Media>

  <Item.Content class="min-w-0">
    <div class="flex min-w-0 flex-wrap items-center gap-1.5">
      <Hint text={title} stripTriggerAttrs>
        {#snippet children(props)}
          <Item.Title {...props} class="max-w-full truncate text-xs">
            {title}
          </Item.Title>
        {/snippet}
      </Hint>
      {#if badge}
        <Badge variant={badgeVariant} class="h-4 px-1.5 text-[10px]">
          {badge}
        </Badge>
      {/if}
    </div>
    {#if description}
      <Item.Description class="text-[11px] leading-snug">
        {description}
      </Item.Description>
    {/if}
  </Item.Content>

  {#if actions}
    <Item.Actions class="gap-1">
      {@render actions()}
    </Item.Actions>
  {/if}

  {#if footer}
    <Item.Footer class="basis-full">
      {@render footer()}
    </Item.Footer>
  {/if}
</Item.Root>
