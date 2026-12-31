<script lang="ts">
  import * as Select from "#lib/components/ui/select/index.js";
  import * as Tooltip from "#lib/components/ui/tooltip/index.js";
  import { cn } from "#lib/utils.js";

  export interface ModelInfoField {
    label: string;
    value: string;
    fullWidth?: boolean;
    tabular?: boolean;
  }

  let {
    value,
    label,
    title,
    description,
    fields,
  }: {
    value: string;
    label: string;
    title: string;
    description: string;
    fields: readonly ModelInfoField[];
  } = $props();
</script>

<Tooltip.Root disableHoverableContent>
  <Tooltip.Trigger>
    {#snippet child({ props })}
      {const triggerProps = $derived.by(() => {
        const { type: _type, tabindex: _tabindex, ...rest } = props;
        return rest;
      })}
      <div {...triggerProps} class="w-full">
        <Select.Item {value} {label} class="text-xs" />
      </div>
    {/snippet}
  </Tooltip.Trigger>
  <Tooltip.Content
    side="right"
    sideOffset={10}
    class="pointer-events-none z-60 flex w-64 max-w-xs flex-col items-stretch gap-2 rounded-lg p-3 text-left shadow-lg"
  >
    <div class="space-y-0.5">
      <p class="text-background text-xs font-semibold">{title}</p>
      <p class="text-background/75 text-[11px] leading-snug">{description}</p>
    </div>
    <div class="border-background/15 grid grid-cols-2 gap-x-3 gap-y-2 border-t pt-2">
      {#each fields as field (field.label)}
        <div class={field.fullWidth ? "col-span-2 min-w-0" : "min-w-0"}>
          <span class="text-background/55 block text-[9px] font-medium tracking-wider uppercase">
            {field.label}
          </span>
          <span
            class={cn(
              "text-background block text-[11px] leading-snug font-medium",
              field.tabular && "tabular-nums",
            )}
          >
            {field.value}
          </span>
        </div>
      {/each}
    </div>
  </Tooltip.Content>
</Tooltip.Root>
