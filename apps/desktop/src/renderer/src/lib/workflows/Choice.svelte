<script lang="ts" generics="T extends string">
  import * as Select from "#lib/components/ui/select/index.js";

  let {
    label,
    value,
    options,
    disabled = false,
    change,
  }: {
    label: string;
    value: T;
    options: { value: T; label: string; disabled?: boolean }[];
    disabled?: boolean;
    change: (value: T) => void;
  } = $props();
</script>

<div class="flex min-w-0 flex-col gap-1.5">
  <span class="text-muted-foreground text-[11px] font-medium">{label}</span>
  <Select.Root
    type="single"
    {value}
    {disabled}
    onValueChange={(next) => {
      if (next) change(next as T);
    }}
  >
    <Select.Trigger size="sm" aria-label={label} class="w-full text-xs">
      {options.find((option) => option.value === value)?.label ?? value}
    </Select.Trigger>
    <Select.Content>
      {#each options as option (option.value)}
        <Select.Item
          class="text-xs"
          value={option.value}
          label={option.label}
          disabled={option.disabled}
        />
      {/each}
    </Select.Content>
  </Select.Root>
</div>
