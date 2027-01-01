<script lang="ts" generics="T extends object">
  import { Cancel01Icon } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import type { Snippet } from "svelte";

  import Hint from "#lib/components/Hint.svelte";
  import { Button } from "#lib/components/ui/button/index.js";

  let {
    items,
    label,
    itemLabel,
    children,
    onInsert,
    onChange,
    disabled,
    compact = false,
  }: {
    items: T[];
    label: string;
    itemLabel: (item: T) => string;
    children: Snippet<[T, number]>;
    onChange: (items: T[]) => void;
    onInsert?: (type: string, index: number) => void;
    disabled: boolean;
    compact?: boolean;
  } = $props();

  let dragging = $state<number | null>(null);
  let insertion = $state<number | null>(null);
  let announcement = $state("");
  let list: HTMLOListElement;

  function move(from: number, to: number) {
    if (disabled || from === to || to < 0 || to >= items.length) return;
    const copy = [...items];
    const [item] = copy.splice(from, 1);
    copy.splice(to, 0, item);
    onChange(copy);
    announcement = `${itemLabel(item)} moved to position ${to + 1} of ${items.length}`;
  }

  function over(event: DragEvent) {
    if (
      disabled ||
      (dragging === null &&
        !(onInsert && event.dataTransfer?.types.includes("application/x-postkit-step")))
    )
      return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = dragging === null ? "copy" : "move";
    const index = Array.from(list.children)
      .slice(0, items.length)
      .findIndex((el) => {
        const rect = el.getBoundingClientRect();
        return event.clientY < rect.top + rect.height / 2;
      });
    insertion = index < 0 ? items.length : index;
  }

  function drop(event: DragEvent) {
    if (disabled || insertion === null) return;
    const type = event.dataTransfer?.getData("application/x-postkit-step");
    if (dragging !== null) move(dragging, insertion - Number(dragging < insertion));
    else if (type) onInsert?.(type, insertion);
    else return;
    event.preventDefault();
    insertion = dragging = null;
  }
</script>

<ol
  bind:this={list}
  aria-label={label}
  class="relative"
  ondragover={over}
  ondrop={drop}
  ondragleave={(e) => {
    if (!list.contains(e.relatedTarget as Node | null)) insertion = null;
  }}
>
  {#if !items.length && onInsert}
    <li
      class={[
        "text-muted-foreground rounded-xl border border-dashed p-4 text-center",
        insertion === 0 && "border-primary bg-muted",
      ]}
    >
      Drag a step here or click one below
    </li>
  {/if}
  {#each items as item, index (item)}
    <li class={["relative", !compact && index > 0 && "pt-2"]}>
      {#if insertion === index}
        <span
          class="bg-primary pointer-events-none absolute inset-x-1 top-0 z-10 h-0.5 rounded-full"
        ></span>
      {/if}
      <div
        class={[
          compact
            ? "flex items-center gap-2 py-1"
            : "bg-card flex items-start gap-1.5 rounded-xl border p-2",
          dragging === index && "opacity-40",
        ]}
      >
        <Hint text="Drag to reorder or use ↑ and ↓">
          {#snippet children(props)}
            <button
              {...props}
              type="button"
              draggable={!disabled && items.length > 1}
              disabled={disabled || items.length < 2}
              class="text-muted-foreground hover:text-foreground flex h-7 w-5 shrink-0 cursor-grab items-center justify-center rounded-sm active:cursor-grabbing disabled:cursor-default disabled:opacity-40"
              aria-label={`Move ${itemLabel(item)}, position ${index + 1}. Use up and down arrows.`}
              onkeydown={(event) => {
                if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                event.preventDefault();
                move(index, index + (event.key === "ArrowUp" ? -1 : 1));
              }}
              ondragstart={(event) => {
                if (!event.dataTransfer) return;
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("application/x-postkit-reorder", String(index));
                event.dataTransfer.setDragImage(event.currentTarget.parentElement!, 16, 15);
                dragging = index;
              }}
              ondragend={() => {
                dragging = insertion = null;
              }}
            >
              <span class="grip"></span>
            </button>
          {/snippet}
        </Hint>
        <div class="min-w-0 flex-1">{@render children(item, index)}</div>
        <Hint text="Remove">
          {#snippet children(props)}
            <Button
              {...props}
              variant="ghost"
              size="icon-sm"
              class="text-muted-foreground hover:text-foreground"
              {disabled}
              aria-label={`Remove ${itemLabel(item)}`}
              onclick={() => onChange(items.filter((_, i) => i !== index))}
            >
              <HugeiconsIcon icon={Cancel01Icon} size={13} />
            </Button>
          {/snippet}
        </Hint>
      </div>
    </li>
  {/each}
  {#if items.length && insertion === items.length}
    <li
      aria-hidden="true"
      class="bg-primary pointer-events-none absolute inset-x-1 bottom-0 h-0.5 rounded-full"
    ></li>
  {/if}
</ol>
<span class="sr-only" aria-live="polite">{announcement}</span>

<style>
  .grip {
    width: 10px;
    height: 15px;
    background: radial-gradient(circle, currentColor 1px, transparent 1.4px) 0 0 / 5px 5px;
  }
</style>
