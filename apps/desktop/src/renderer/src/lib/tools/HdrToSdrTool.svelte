<script lang="ts">
  import {
    Add01Icon,
    AiMicIcon,
    AlertCircleIcon,
    Cancel01Icon,
    CheckmarkCircle02Icon,
    Download01Icon,
    Exchange01Icon,
    Folder01Icon,
    Hdr01Icon,
    InformationCircleIcon,
    KeyframesMultipleRemoveIcon,
    PlayIcon,
    SpeachToTextIcon,
  } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import type {
    BatchConvertResult,
    BatchItemInput,
    ConvertProgress,
    ConvertResult,
    EncoderPreference,
    HardwareEncoderInfo,
    InstallProgress,
    MediaInfo,
    OutputFormat,
    PremiereProject,
    ProbeFileResult,
    QualityPreset,
    ToneMapAlgorithm,
    ToolchainStatus,
    ToolId,
    VideoCodec,
  } from "@postkit/media/rpc";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";

  import Hint from "#lib/components/Hint.svelte";
  import PremiereButton from "#lib/components/PremiereButton.svelte";
  import { Attachment } from "#lib/components/ui/attachment/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import {
    buildOutputPath,
    formatAudioChannels,
    formatBitrate,
    formatBytes,
    formatCapturedAt,
    formatDuration,
    normalizePathKey,
    replaceExtension,
  } from "#lib/format.js";
  import { autoSendToPremiere } from "#lib/premiere.svelte.js";
  import { desktopRpc, isDesktopRuntime, onRpcMessage } from "#lib/rpc.js";

  import { type BatchItem, createBatchQueue } from "./batch-queue.js";
  import { planConversionOutputs } from "./hdr-outputs.js";

  interface ItemConfig {
    format: OutputFormat;
    codec: VideoCodec;
    toneMap: ToneMapAlgorithm;
    quality: QualityPreset;
    encoderPreference: EncoderPreference;
  }

  interface QueueItem extends ItemConfig, BatchItem<ConvertProgress, ConvertResult> {
    media: MediaInfo;
    outputDir: string | null;
    outputPath: string;
  }

  interface Props {
    toolchain: ToolchainStatus | null;
    toolchainReady: boolean;
    installProgress: InstallProgress | null;
    installingToolchain: boolean;
    isUpdating: boolean;
    onInstallToolchain: () => Promise<void>;
    onActiveJobChange: (running: boolean) => void;
    onHandoff: (tool: ToolId, filePaths: string[], project?: PremiereProject) => void;
  }

  let {
    toolchain,
    toolchainReady,
    installProgress,
    installingToolchain,
    isUpdating,
    onInstallToolchain,
    onActiveJobChange,
    onHandoff,
  }: Props = $props();

  const FORMAT_LABELS: Record<OutputFormat, string> = {
    mp4: "MP4",
    mkv: "MKV",
    mov: "MOV",
  };

  const CODEC_LABELS: Record<VideoCodec, string> = {
    h264: "H.264 (AVC)",
    h265: "H.265 (HEVC)",
    prores: "ProRes 422",
  };

  const TONEMAP_LABELS: Record<ToneMapAlgorithm, string> = {
    natural: "Natural · Accurate (Default)",
    "bt.2446a": "ITU Standard · BT.2446a",
    spline: "Adaptive · Spline",
    hable: "Filmic · Hable",
    "bt.2390": "Broadcast · Bright (BT.2390)",
    mobius: "Smooth Knee · Mobius",
    reinhard: "Classic · Reinhard",
  };

  const QUALITY_LABELS: Record<QualityPreset, string> = {
    lossless: "Lossless",
    high: "High",
    balanced: "Balanced",
    low: "Low",
  };

  const CONCURRENCY_LABELS: Record<string, string> = {
    "1": "1 (Sequential)",
    "2": "2 (Parallel)",
    "3": "3 (Parallel)",
    "4": "4 (Parallel)",
  };

  const batch = $state(createBatchQueue<QueueItem>(autoSendToPremiere));
  const queue = $derived(batch.items);
  let selectedItemId = $state<string | null>(null);
  let collapsedInfoIds = $state<Record<string, boolean>>({});
  let expandedInfoIds = $state<Record<string, boolean>>({});
  let concurrency = $state("2");

  let probing = $state(false);
  let batchResult = $state<BatchConvertResult | null>(null);
  let errorMessage = $state<string | null>(null);
  let audioHandoffPaths = $state<string[]>([]);
  let audioHandoffProject = $state<PremiereProject>();

  $effect(() => {
    onActiveJobChange(batch.busy);
  });

  const isBatch = $derived(queue.length > 1);
  const canConvert = $derived(!batch.busy && batch.action !== "repeat");
  const selectedItem = $derived.by(() => {
    return queue.find((item) => item.id === selectedItemId) ?? queue[0] ?? null;
  });

  function getCompatibleHardwareEncoders(
    itemCodec: VideoCodec,
    itemQuality: QualityPreset,
  ): HardwareEncoderInfo[] {
    const list = toolchain?.hardwareEncoders ?? [];
    if (itemCodec === "prores") return [];
    return list.filter((hw) => {
      if (itemQuality === "lossless" && hw.backend !== "nvenc") return false;
      return itemCodec === "h265" ? Boolean(hw.h265) : Boolean(hw.h264);
    });
  }

  const availableCodecs = $derived<VideoCodec[]>(
    selectedItem?.format === "mov" ? ["h264", "h265", "prores"] : ["h264", "h265"],
  );

  const compatibleHardwareEncoders = $derived.by(() => {
    if (!selectedItem) return [];
    return getCompatibleHardwareEncoders(selectedItem.codec, selectedItem.quality);
  });

  const selectedEncoderLabel = $derived.by(() => {
    const pref = selectedItem?.encoderPreference ?? "auto";
    if (pref === "auto") {
      return compatibleHardwareEncoders[0]
        ? `Auto (${compatibleHardwareEncoders[0].vendor})`
        : "Auto (CPU)";
    }
    if (pref === "cpu") {
      return `CPU · ${toolchain?.cpuName ?? "Software"}`;
    }
    const matched = (toolchain?.hardwareEncoders ?? []).find((hw) => hw.backend === pref);
    return matched
      ? `${matched.vendor}${matched.gpuName ? ` · ${matched.gpuName}` : ""}`
      : "Auto (CPU)";
  });

  const batchProgressStats = $derived.by(() => {
    const total = queue.length;
    if (total === 0) return { percent: 0, completed: 0, running: 0, failed: 0 };
    let sum = 0;
    let completed = 0;
    let running = 0;
    let failed = 0;
    for (const item of queue) {
      if (item.status === "completed") {
        completed++;
        sum += 100;
      } else if (item.status === "failed" || item.status === "cancelled") {
        failed++;
        sum += 100;
      } else if (item.status === "running") {
        running++;
        sum += item.progress?.percent ?? 0;
      }
    }
    return {
      percent: Math.round((sum / total) * 10) / 10,
      completed,
      running,
      failed,
    };
  });

  function normalizeItemConfig(item: QueueItem): QueueItem {
    const nextCodec: VideoCodec =
      item.format !== "mov" && item.codec === "prores" ? "h264" : item.codec;
    const compat = getCompatibleHardwareEncoders(nextCodec, item.quality);
    const nextPref: EncoderPreference =
      item.encoderPreference !== "auto" &&
      item.encoderPreference !== "cpu" &&
      !compat.some((hw) => hw.backend === item.encoderPreference)
        ? "auto"
        : item.encoderPreference;
    return { ...item, codec: nextCodec, encoderPreference: nextPref };
  }

  function updateSelectedItem(patch: Partial<QueueItem>) {
    if (!selectedItem || batch.busy) return;
    batch.items = queue.map((item) => {
      if (item.id !== selectedItem.id) return item;
      const merged: QueueItem = { ...item, ...patch };
      if (
        patch.format &&
        patch.format !== item.format &&
        !patch.outputPath &&
        item.outputPath.trim()
      ) {
        merged.outputPath = replaceExtension(item.outputPath, patch.format);
      }
      return normalizeItemConfig(merged);
    });
  }

  function applySelectedToAll() {
    if (!selectedItem || batch.busy || queue.length < 2) return;
    const source = selectedItem;
    batch.items = queue.map((item) => {
      if (item.id === source.id || item.status === "completed") return item;
      return normalizeItemConfig({
        ...item,
        format: source.format,
        codec: source.codec,
        toneMap: source.toneMap,
        quality: source.quality,
        encoderPreference: source.encoderPreference,
        outputDir: source.outputDir,
        outputPath: buildOutputPath(item.media.filePath, "_sdr", source.format, source.outputDir),
      });
    });
  }

  function buildBatchInputs(items: readonly QueueItem[]): BatchItemInput[] {
    return planConversionOutputs(
      items.map((item) => ({
        id: item.id,
        inputPath: item.media.filePath,
        outputPath:
          item.outputPath.trim() ||
          buildOutputPath(item.media.filePath, "_sdr", item.format, item.outputDir),
        format: item.format,
        codec: item.codec,
        toneMap: item.toneMap,
        quality: item.quality,
        encoderPreference: item.encoderPreference,
      })),
      queue.flatMap((item) => (item.result ? [item.result.outputPath] : [])),
      normalizePathKey,
    );
  }

  function formatAspectRatio(width: number, height: number): string | null {
    if (!width || !height) return null;
    let a = width;
    let b = height;
    while (b !== 0) {
      const t = a % b;
      a = b;
      b = t;
    }
    const rw = width / a;
    const rh = height / a;
    return rw <= 32 && rh <= 32 ? `${rw}:${rh}` : `${(width / height).toFixed(2)}:1`;
  }

  function getVideoSpecs(media: MediaInfo): Array<{ label: string; value: string }> {
    const videoParts = [
      media.codecName.toUpperCase(),
      media.codecProfile,
      media.bitDepth ? `${media.bitDepth}-bit` : null,
    ].filter(Boolean);

    const colorParts = [
      media.colorPrimaries,
      media.colorTransfer,
      media.hdrPeakNits ? `${media.hdrPeakNits} nits` : null,
    ].filter(Boolean);

    const audioValue = media.hasAudio
      ? [
          media.audioCodec?.toUpperCase(),
          formatAudioChannels(media.audioChannels),
          media.audioSampleRate ? `${Math.round(media.audioSampleRate / 100) / 10} kHz` : null,
        ]
          .filter(Boolean)
          .join(" · ") || "Available"
      : "None";

    const specs = [
      {
        label: "Resolution",
        value: `${media.width}×${media.height}${media.fps ? ` · ${media.fps} fps` : ""}`,
      },
      { label: "Format", value: media.containerFormat ?? "—" },
      { label: "Size", value: formatBytes(media.fileSizeBytes) },
      { label: "Video", value: videoParts.join(" · ") },
      { label: "Bitrate", value: formatBitrate(media.videoBitrateBps ?? media.bitrateBps) ?? "—" },
      { label: "Duration", value: formatDuration(media.durationSeconds) },
      { label: "Color", value: colorParts.join(" · ") },
      { label: "Aspect Ratio", value: formatAspectRatio(media.width, media.height) ?? "—" },
      { label: "Audio", value: audioValue },
    ];
    if (media.device) specs.push({ label: "Device", value: media.device });
    const captured = formatCapturedAt(media.capturedAt);
    if (captured) specs.push({ label: "Captured", value: captured });
    return specs;
  }

  function hdrBadgeLabel(info: MediaInfo): string {
    if (info.dolbyVisionProfile !== null) return `Dolby Vision · P${info.dolbyVisionProfile}`;
    switch (info.hdrType) {
      case "pq":
        return "HDR10 · PQ";
      case "hlg":
        return "HDR · HLG";
      case "bt2020":
        return "BT.2020";
      case "sdr":
        return `SDR (${info.colorPrimaries})`;
    }
  }

  function itemDescription(item: QueueItem): string | undefined {
    if (item.status === "completed" && item.result) {
      return `Done (${item.result.engineUsed} · ${item.result.videoEncoder}) in ${(item.result.durationMs / 1000).toFixed(1)}s`;
    }
    if (item.status === "failed") return "Failed";
    if (item.status === "cancelled") return "Cancelled";
    const source = item.premiereProject ? `Premiere Pro · ${item.premiereProject.name}` : undefined;
    if (isBatch) {
      const enc =
        item.encoderPreference === "auto"
          ? "Auto"
          : item.encoderPreference === "cpu"
            ? "CPU"
            : item.encoderPreference.toUpperCase();
      const config = `${FORMAT_LABELS[item.format]} · ${CODEC_LABELS[item.codec]} · ${QUALITY_LABELS[item.quality]} · ${enc}`;
      return source ? `${config} · ${source}` : config;
    }
    return source;
  }

  function appendProbedMedia(infos: MediaInfo[], replaceAll: boolean, project?: PremiereProject) {
    if (infos.length === 0) return 0;
    const defaults: ItemConfig = selectedItem
      ? {
          format: selectedItem.format,
          codec: selectedItem.codec,
          toneMap: selectedItem.toneMap,
          quality: selectedItem.quality,
          encoderPreference: selectedItem.encoderPreference,
        }
      : {
          format: "mp4",
          codec: "h264",
          toneMap: "natural",
          quality: "balanced",
          encoderPreference: "auto",
        };

    const existingPaths = replaceAll
      ? new Set<string>()
      : new Set(queue.map((q) => normalizePathKey(q.media.filePath)));
    const additions: QueueItem[] = [];

    for (const info of infos) {
      const key = normalizePathKey(info.filePath);
      if (existingPaths.has(key)) continue;
      existingPaths.add(key);
      additions.push(
        normalizeItemConfig({
          id: crypto.randomUUID(),
          premiereProject: project,
          media: info,
          ...defaults,
          outputDir: null,
          outputPath: buildOutputPath(info.filePath, "_sdr", defaults.format, null),
          status: "queued",
          progress: null,
          result: null,
          error: null,
        }),
      );
    }

    if (!additions.length) return 0;
    batchResult = null;
    errorMessage = null;
    if (replaceAll) {
      batch.items = additions;
      selectedItemId = additions[0]?.id ?? null;
      collapsedInfoIds = {};
      expandedInfoIds = {};
    } else {
      batch.items = [...queue, ...additions];
      if (selectedItem?.status === "completed") selectedItemId = additions[0]!.id;
    }
    return additions.length;
  }

  function handleProbeResults(
    results: ProbeFileResult[],
    replaceAll: boolean,
    project?: PremiereProject,
  ) {
    const validVideos: MediaInfo[] = [];
    const audioOnly: string[] = [];
    const rejected: Array<Extract<ProbeFileResult, { ok: false }>> = [];

    for (const entry of results) {
      if (entry.ok) {
        if (entry.media.mediaKind === "audio") {
          audioOnly.push(entry.media.filePath);
        } else {
          validVideos.push(entry.media);
        }
      } else {
        rejected.push(entry);
      }
    }

    const count = appendProbedMedia(validVideos, replaceAll, project);

    if (audioOnly.length > 0) {
      audioHandoffPaths = audioOnly;
      audioHandoffProject = project;
    }

    if (rejected.length === 1 && rejected[0]) {
      errorMessage = `${rejected[0].fileName}: ${rejected[0].message}`;
    } else if (rejected.length > 1) {
      const names = rejected
        .slice(0, 3)
        .map((r) => r.fileName)
        .join(", ");
      const suffix = rejected.length > 3 ? ` +${rejected.length - 3} more` : "";
      errorMessage = `${rejected.length} files skipped: ${names}${suffix}`;
    }
    return count;
  }

  export async function enqueuePaths(
    filePaths: string[],
    project?: PremiereProject,
  ): Promise<number> {
    if (!isDesktopRuntime || !toolchainReady || probing || batch.busy || isUpdating) return 0;
    if (filePaths.length === 0) return 0;

    errorMessage = null;
    audioHandoffPaths = [];
    probing = true;
    try {
      const probed = await desktopRpc.probeMediaFiles({ filePaths });
      return handleProbeResults(probed, batch.action === "repeat", project);
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
      return 0;
    } finally {
      probing = false;
    }
  }

  async function handlePickInputs(replaceAll = false) {
    if (!isDesktopRuntime || !toolchainReady || probing || batch.busy || isUpdating) return;
    errorMessage = null;
    audioHandoffPaths = [];
    probing = true;
    try {
      const picked = await desktopRpc.pickMediaFiles();
      handleProbeResults(picked, replaceAll);
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      probing = false;
    }
  }

  async function handlePickOutputFolder() {
    if (!isDesktopRuntime || !selectedItem || batch.busy) return;
    try {
      const rawParent = selectedItem.media.filePath.replace(/[\\/][^\\/]+$/, "");
      const startFrom =
        selectedItem.outputDir ?? (/^[A-Za-z]:$/.test(rawParent) ? `${rawParent}\\` : rawParent);
      const folder = await desktopRpc.pickOutputFolder({ startingFolder: startFrom });
      if (folder) {
        updateSelectedItem({
          outputDir: folder,
          outputPath: buildOutputPath(
            selectedItem.media.filePath,
            "_sdr",
            selectedItem.format,
            folder,
          ),
        });
      }
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  function selectUnfinishedItem() {
    if (selectedItem?.status === "completed") {
      selectedItemId = queue.find((item) => item.status !== "completed")?.id ?? selectedItem.id;
    }
  }

  function removeItem(id: string) {
    if (batch.busy) return;
    batch.items = queue.filter((item) => item.id !== id);
    const { [id]: _, ...remainingCollapsed } = collapsedInfoIds;
    collapsedInfoIds = remainingCollapsed;
    const { [id]: __, ...remainingExpanded } = expandedInfoIds;
    expandedInfoIds = remainingExpanded;
    if (selectedItemId === id) selectedItemId = queue[0]?.id ?? null;
    selectUnfinishedItem();
    if (queue.length === 0) batchResult = null;
  }

  function handleToggleInfo(id: string) {
    if (isBatch) {
      expandedInfoIds = { ...expandedInfoIds, [id]: !expandedInfoIds[id] };
      return;
    }
    collapsedInfoIds = { ...collapsedInfoIds, [id]: !collapsedInfoIds[id] };
  }

  async function handleConvert() {
    if (
      !isDesktopRuntime ||
      !toolchainReady ||
      queue.length === 0 ||
      probing ||
      !canConvert ||
      isUpdating
    )
      return;
    errorMessage = null;
    batchResult = null;

    try {
      await batch.start((pending) =>
        desktopRpc.startBatchConversion({
          items: buildBatchInputs(pending),
          concurrency: Number(concurrency) || 2,
        }),
      );
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleCancel() {
    try {
      await batch.cancel(desktopRpc.cancelConversion);
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  function handleReset() {
    if (batch.busy) return;
    batch.items = [];
    selectedItemId = null;
    collapsedInfoIds = {};
    expandedInfoIds = {};
    batchResult = null;
    errorMessage = null;
    audioHandoffPaths = [];
  }

  onMount(() => {
    const unsubs = [
      onRpcMessage("batchItemStart", ({ jobId, itemId }) => batch.progress(jobId, itemId, null)),
      onRpcMessage("batchItemProgress", ({ jobId, itemId, ...progress }) =>
        batch.progress(jobId, itemId, progress),
      ),
      onRpcMessage("batchItemComplete", ({ jobId, itemId, ...result }) =>
        batch.complete(jobId, itemId, result),
      ),
      onRpcMessage("batchItemError", ({ jobId, itemId, message }) =>
        batch.fail(jobId, itemId, message),
      ),
      onRpcMessage("batchComplete", ({ jobId, ...res }) => {
        if (batch.finish(jobId, res.results)) {
          batchResult = res;
          selectUnfinishedItem();
          if (res.failedCount === 0) {
            toast.success(
              res.completedCount === 1
                ? "Conversion complete"
                : `Converted ${res.completedCount} videos`,
            );
          } else if (res.completedCount === 0) {
            toast.error(
              res.failedCount === 1 ? "Conversion failed" : `${res.failedCount} conversions failed`,
            );
          } else {
            toast.warning(`Converted ${res.completedCount}, ${res.failedCount} failed`);
          }
        }
      }),
      onRpcMessage("batchStopped", ({ jobId, error }) => {
        if (!batch.stop(jobId, error)) return;
        selectUnfinishedItem();
        if (error) toast.error(error);
        else toast.info("Conversion cancelled");
      }),
    ];
    return () => {
      for (const unsub of unsubs) unsub();
    };
  });
</script>

<div class="flex flex-col gap-5">
  <header class="flex items-start justify-between gap-3">
    <div>
      <div class="flex items-center gap-2">
        <h1 class="text-base font-semibold tracking-tight">HDR to SDR</h1>
        <span
          class="border-border bg-secondary text-secondary-foreground rounded-md border px-1.5 py-0.5 text-[11px] font-medium"
        >
          {toolchain?.hasLibplacebo ? "GPU" : "CPU"}
        </span>
      </div>
      <p class="text-muted-foreground text-xs">
        Tone map HDR videos to BT.709 SDR with hardware encoding
      </p>
    </div>
  </header>

  {#if audioHandoffPaths.length > 0}
    <div
      class="border-border bg-card flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-xs"
    >
      <span class="text-foreground">
        {audioHandoffPaths.length === 1
          ? "That file is audio-only. Send it to an audio tool?"
          : `${audioHandoffPaths.length} files are audio-only. Send them to an audio tool?`}
      </span>
      <div class="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          variant="outline"
          onclick={() => {
            const paths = [...audioHandoffPaths];
            audioHandoffPaths = [];
            onHandoff("audio-cleanup", paths, audioHandoffProject);
          }}
        >
          <HugeiconsIcon icon={AiMicIcon} size={13} />
          Audio Cleanup
        </Button>
        <Button
          size="sm"
          variant="outline"
          onclick={() => {
            const paths = [...audioHandoffPaths];
            audioHandoffPaths = [];
            onHandoff("vocal-separator", paths, audioHandoffProject);
          }}
        >
          <HugeiconsIcon icon={KeyframesMultipleRemoveIcon} size={13} />
          Separate vocals
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onclick={() => {
            const paths = [...audioHandoffPaths];
            audioHandoffPaths = [];
            onHandoff("transcribe", paths, audioHandoffProject);
          }}
        >
          <HugeiconsIcon icon={SpeachToTextIcon} size={13} />
          Transcribe
        </Button>
        <Button
          size="icon"
          variant="ghost"
          aria-label="Dismiss"
          onclick={() => (audioHandoffPaths = [])}
        >
          <HugeiconsIcon icon={Cancel01Icon} size={13} />
        </Button>
      </div>
    </div>
  {/if}

  {#if isDesktopRuntime && toolchain === null}
    <div
      class="border-border bg-card/50 flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed px-6 py-12 text-center"
    >
      <div
        class="border-border bg-background text-muted-foreground flex size-11 items-center justify-center rounded-full border"
      >
        <HugeiconsIcon icon={Download01Icon} size={20} />
      </div>
      <div class="space-y-1">
        <p class="text-sm font-medium">Checking FFmpeg...</p>
        <p class="text-muted-foreground text-xs">
          Verifying local FFmpeg and hardware encoder support
        </p>
      </div>
    </div>
  {:else if isDesktopRuntime && toolchain && !toolchain.ready}
    <div
      class="border-border bg-card/50 flex flex-col items-center justify-center gap-4 rounded-lg border border-dashed px-6 py-12 text-center"
    >
      <div
        class="border-border bg-background text-muted-foreground flex size-11 items-center justify-center rounded-full border"
      >
        <HugeiconsIcon icon={Download01Icon} size={20} />
      </div>
      <div class="space-y-1">
        <p class="text-sm font-medium">FFmpeg setup required</p>
        <p class="text-muted-foreground max-w-sm text-xs">
          PostKit needs FFmpeg and FFprobe to inspect, convert, extract audio, and remux media.
        </p>
      </div>
      {#if installProgress}
        <div class="border-border bg-background w-full max-w-sm rounded-lg border p-3 text-left">
          <div class="flex items-center justify-between gap-2 text-xs">
            <span class="truncate font-medium">{installProgress.message}</span>
            {#if installProgress.percent !== undefined}
              <span class="text-muted-foreground shrink-0 tabular-nums"
                >{installProgress.percent}%</span
              >
            {/if}
          </div>
          {#if installProgress.percent !== undefined}
            <div class="bg-secondary mt-2 h-1.5 w-full overflow-hidden rounded-full">
              <div
                class="bg-primary h-full transition-all duration-150"
                style:width={`${installProgress.percent}%`}
              ></div>
            </div>
          {/if}
        </div>
      {/if}
      {#if toolchain.error && !errorMessage}
        <p class="text-destructive max-w-sm text-xs">{toolchain.error}</p>
      {/if}
      <Button disabled={installingToolchain || isUpdating} onclick={onInstallToolchain}>
        <HugeiconsIcon icon={Download01Icon} size={14} />
        {installingToolchain ? "Setting up FFmpeg..." : "Setup FFmpeg"}
      </Button>
    </div>
  {:else if queue.length === 0}
    <button
      type="button"
      class="group border-border bg-card/50 hover:border-foreground/30 hover:bg-card flex cursor-pointer flex-col items-center justify-center gap-3 rounded-lg border border-dashed px-6 py-14 text-center transition-colors disabled:cursor-not-allowed"
      disabled={probing || isUpdating}
      onclick={() => handlePickInputs(true)}
    >
      <div
        class="border-border bg-background text-muted-foreground group-hover:text-foreground flex size-11 items-center justify-center rounded-full border transition-colors"
      >
        <HugeiconsIcon icon={Hdr01Icon} size={20} />
      </div>
      <div class="space-y-1">
        <p class="text-sm font-medium">
          {probing ? "Inspecting videos..." : "Select HDR videos"}
        </p>
        <p class="text-muted-foreground text-xs">
          Click to pick one or multiple files, or drop them anywhere in this window
        </p>
      </div>
    </button>
  {:else if selectedItem}
    <section class="flex flex-col gap-2">
      {#if isBatch}
        {#if batch.busy}
          <div class="border-border bg-card flex flex-col gap-2 rounded-lg border px-3 py-2.5">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="text-foreground font-medium">
                Converting {batchProgressStats.completed + batchProgressStats.failed} of {queue.length}
                ({batchProgressStats.running} active)...
              </span>
              <div class="flex items-center gap-2.5">
                <span class="font-semibold tabular-nums">
                  {batchProgressStats.percent.toFixed(1)}%
                </span>
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={batch.starting || batch.cancelling}
                  onclick={handleCancel}
                >
                  <HugeiconsIcon icon={Cancel01Icon} size={14} />
                  {batch.cancelling ? "Cancelling..." : "Cancel"}
                </Button>
              </div>
            </div>
            <div class="bg-secondary h-1.5 w-full overflow-hidden rounded-full">
              <div
                class="bg-primary h-full transition-all duration-150"
                style:width={`${batchProgressStats.percent}%`}
              ></div>
            </div>
          </div>
        {:else if batchResult || batch.action === "repeat"}
          <div
            class="border-border bg-card flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
          >
            <div class="flex items-center gap-2">
              <HugeiconsIcon
                icon={CheckmarkCircle02Icon}
                size={15}
                class="text-foreground shrink-0"
              />
              <span class="text-foreground font-medium">
                {batchProgressStats.completed} converted{#if batchProgressStats.failed > 0},
                  {batchProgressStats.failed} unfinished{/if}
              </span>
              {#if batchResult}
                <span class="text-muted-foreground">
                  · Last run {(batchResult.durationMs / 1000).toFixed(1)}s
                </span>
              {/if}
            </div>
            <Button variant="ghost" size="icon" aria-label="Clear" onclick={handleReset}>
              <HugeiconsIcon icon={Cancel01Icon} size={14} />
            </Button>
          </div>
        {:else}
          <div class="flex items-center justify-between gap-2 text-xs">
            <span class="text-muted-foreground font-medium">
              {queue.length} videos · click a file to configure
            </span>
          </div>
        {/if}
      {/if}

      <div class="flex flex-col gap-2">
        {#each queue as item (item.id)}
          {const noticeText = $derived(
            !item.media.isHdr && !batch.busy && item.status !== "completed"
              ? `Not HDR (${item.media.colorPrimaries}/${item.media.colorTransfer}) — will normalize to standard SDR.`
              : null,
          )}
          {const itemErrorText = $derived(
            item.status === "failed" ? (item.error ?? "Conversion failed") : null,
          )}
          {const infoVisible = $derived(
            isBatch ? Boolean(expandedInfoIds[item.id]) : !collapsedInfoIds[item.id],
          )}
          {const showItemProgress = $derived(
            batch.busy && (item.status === "running" || (!isBatch && item.status === "queued")),
          )}
          {const showSingleCompleted = $derived(
            !isBatch && !batch.busy && item.status === "completed" && Boolean(item.result),
          )}
          {const showSingleFailed = $derived(!isBatch && !batch.busy && item.status === "failed")}
          {#snippet itemFooter()}
            <div class="flex w-full flex-col gap-2">
              {#if infoVisible}
                <div class="border-border/70 bg-background/60 rounded-md border px-3 py-2.5">
                  <div class="grid grid-cols-3 gap-x-4 gap-y-3.5">
                    {#each getVideoSpecs(item.media) as spec (spec.label)}
                      <div class="min-w-0">
                        <span
                          class="text-muted-foreground block text-[10px] font-medium tracking-wider uppercase"
                        >
                          {spec.label}
                        </span>
                        <span
                          class="text-foreground block truncate text-xs font-medium tabular-nums"
                        >
                          {spec.value}
                        </span>
                      </div>
                    {/each}
                  </div>
                </div>
              {/if}
              {#if itemErrorText}
                <p
                  class="border-destructive/40 bg-destructive/10 text-destructive w-full rounded-md border px-2.5 py-1.5 text-xs"
                >
                  {itemErrorText}
                </p>
              {:else if noticeText}
                <p
                  class="w-full rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-500"
                >
                  {noticeText}
                </p>
              {/if}
              {#if showItemProgress}
                {const p = $derived(item.progress)}
                <div class="flex flex-col gap-2.5 pt-0.5">
                  <div class="bg-secondary mx-1 h-1.5 overflow-hidden rounded-full">
                    <div
                      class="bg-primary h-full transition-all duration-150"
                      style:width={`${p?.percent ?? 0}%`}
                    ></div>
                  </div>
                  <div
                    class="text-muted-foreground flex items-end justify-between gap-2 text-xs tabular-nums"
                  >
                    <div class="flex flex-col pl-1.5">
                      <span class="text-foreground leading-3.5 font-medium">
                        {(p?.percent ?? 0).toFixed(1)}%{#if p}<span
                            class="text-muted-foreground font-normal"
                          >
                            · {p.engine} · {p.videoEncoder}</span
                          >{/if}
                      </span>
                      <span>
                        {#if p}
                          {formatDuration(p.outTimeSeconds)} / {formatDuration(
                            p.durationSeconds,
                          )}{#if p.speed}
                            · {p.speed}{/if}{#if p.fps}
                            · {p.fps} fps{/if}
                        {:else}
                          Preparing...
                        {/if}
                      </span>
                    </div>
                    {#if !isBatch}
                      <Button
                        variant="destructive"
                        size="sm"
                        disabled={batch.starting || batch.cancelling}
                        onclick={(e: MouseEvent) => {
                          e.stopPropagation();
                          void handleCancel();
                        }}
                      >
                        <HugeiconsIcon icon={Cancel01Icon} size={14} />
                        {batch.cancelling ? "Cancelling..." : "Cancel"}
                      </Button>
                    {/if}
                  </div>
                </div>
              {/if}
              {#if showSingleCompleted && item.result}
                {const res = $derived(item.result)}
                <div class="flex flex-col gap-2 pt-0.5">
                  <Hint text={res.outputPath} contentClass="break-all" stripTriggerAttrs>
                    {#snippet children(props)}
                      <p {...props} class="text-muted-foreground truncate font-mono text-[11px]">
                        {res.outputPath}
                      </p>
                    {/snippet}
                  </Hint>
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex items-center gap-1.5">
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Clear"
                        onclick={(e: MouseEvent) => {
                          e.stopPropagation();
                          handleReset();
                        }}
                      >
                        <HugeiconsIcon icon={Cancel01Icon} size={14} />
                      </Button>
                      {#if item.media.hasAudio}
                        <Button
                          variant="ghost"
                          size="sm"
                          onclick={(e: MouseEvent) => {
                            e.stopPropagation();
                            onHandoff("vocal-separator", [res.outputPath], item.premiereProject);
                          }}
                        >
                          <HugeiconsIcon icon={KeyframesMultipleRemoveIcon} size={13} />
                          Separate vocals
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onclick={(e: MouseEvent) => {
                            e.stopPropagation();
                            onHandoff("transcribe", [res.outputPath], item.premiereProject);
                          }}
                        >
                          <HugeiconsIcon icon={SpeachToTextIcon} size={13} />
                          Transcribe
                        </Button>
                      {/if}
                    </div>
                    <div class="flex flex-wrap items-center gap-2">
                      <PremiereButton result={res} />
                      <Button
                        variant="outline"
                        onclick={(e: MouseEvent) => {
                          e.stopPropagation();
                          void desktopRpc.revealFile({ filePath: res.outputPath });
                        }}
                      >
                        <HugeiconsIcon icon={Folder01Icon} size={14} />
                        Show in Folder
                      </Button>
                      <Button
                        variant="secondary"
                        onclick={(e: MouseEvent) => {
                          e.stopPropagation();
                          void desktopRpc.openFile({ filePath: res.outputPath });
                        }}
                      >
                        <HugeiconsIcon icon={PlayIcon} size={14} />
                        Open Video
                      </Button>
                    </div>
                  </div>
                </div>
              {:else if showSingleFailed}
                <div class="flex justify-end">
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Clear"
                    onclick={(e: MouseEvent) => {
                      e.stopPropagation();
                      handleReset();
                    }}
                  >
                    <HugeiconsIcon icon={Cancel01Icon} size={14} />
                  </Button>
                </div>
              {/if}
            </div>
          {/snippet}

          {#snippet attachmentCard()}
            <Attachment
              title={item.media.fileName}
              badge={hdrBadgeLabel(item.media)}
              badgeVariant="secondary"
              description={itemDescription(item)}
              class={isBatch && selectedItem?.id === item.id ? "border-foreground/25 bg-card" : ""}
              footer={infoVisible ||
              itemErrorText ||
              noticeText ||
              showItemProgress ||
              showSingleCompleted ||
              showSingleFailed
                ? itemFooter
                : undefined}
            >
              {#snippet actions()}
                <Button
                  variant="ghost"
                  class="text-muted-foreground hover:text-foreground h-max w-max p-1"
                  aria-label={infoVisible ? "Hide video info" : "Show video info"}
                  onclick={(e: MouseEvent) => {
                    e.stopPropagation();
                    handleToggleInfo(item.id);
                  }}
                >
                  <HugeiconsIcon icon={InformationCircleIcon} size={14} />
                </Button>
                {#if isBatch && item.status === "completed" && item.result}
                  {const res = $derived(item.result)}
                  <PremiereButton result={res} />
                  {#if item.media.hasAudio}
                    <Hint text="Separate vocals">
                      {#snippet children(props)}
                        <Button
                          {...props}
                          variant="ghost"
                          size="icon"
                          aria-label="Separate vocals"
                          onclick={(e: MouseEvent) => {
                            e.stopPropagation();
                            onHandoff("vocal-separator", [res.outputPath], item.premiereProject);
                          }}
                        >
                          <HugeiconsIcon icon={KeyframesMultipleRemoveIcon} size={14} />
                        </Button>
                      {/snippet}
                    </Hint>
                    <Hint text="Transcribe output">
                      {#snippet children(props)}
                        <Button
                          {...props}
                          variant="ghost"
                          size="icon"
                          aria-label="Transcribe output"
                          onclick={(e: MouseEvent) => {
                            e.stopPropagation();
                            onHandoff("transcribe", [res.outputPath], item.premiereProject);
                          }}
                        >
                          <HugeiconsIcon icon={SpeachToTextIcon} size={14} />
                        </Button>
                      {/snippet}
                    </Hint>
                  {/if}
                  <Hint text="Show in Folder">
                    {#snippet children(props)}
                      <Button
                        {...props}
                        variant="outline"
                        size="icon"
                        aria-label="Show in Folder"
                        onclick={(e: MouseEvent) => {
                          e.stopPropagation();
                          void desktopRpc.revealFile({ filePath: res.outputPath });
                        }}
                      >
                        <HugeiconsIcon icon={Folder01Icon} size={14} />
                      </Button>
                    {/snippet}
                  </Hint>
                  <Hint text="Open Video">
                    {#snippet children(props)}
                      <Button
                        {...props}
                        variant="secondary"
                        size="icon"
                        aria-label="Open Video"
                        onclick={(e: MouseEvent) => {
                          e.stopPropagation();
                          void desktopRpc.openFile({ filePath: res.outputPath });
                        }}
                      >
                        <HugeiconsIcon icon={PlayIcon} size={14} />
                      </Button>
                    {/snippet}
                  </Hint>
                {:else if canConvert}
                  {#if !isBatch}
                    <Hint text="Replace video">
                      {#snippet children(props)}
                        <Button
                          {...props}
                          variant="ghost"
                          class="text-muted-foreground hover:text-foreground h-max w-max p-1"
                          aria-label="Replace video"
                          disabled={probing || isUpdating}
                          onclick={(e: MouseEvent) => {
                            e.stopPropagation();
                            void handlePickInputs(true);
                          }}
                        >
                          <HugeiconsIcon icon={Exchange01Icon} size={14} />
                        </Button>
                      {/snippet}
                    </Hint>
                  {:else}
                    <Hint text="Remove">
                      {#snippet children(props)}
                        <Button
                          {...props}
                          variant="ghost"
                          class="text-muted-foreground hover:text-foreground h-max w-max p-1"
                          aria-label="Remove"
                          onclick={(e: MouseEvent) => {
                            e.stopPropagation();
                            removeItem(item.id);
                          }}
                        >
                          <HugeiconsIcon icon={Cancel01Icon} size={14} />
                        </Button>
                      {/snippet}
                    </Hint>
                  {/if}
                {/if}
              {/snippet}
            </Attachment>
          {/snippet}

          {#if isBatch}
            <div
              class="cursor-pointer rounded-xl outline-none"
              role="button"
              tabindex="0"
              aria-pressed={selectedItem?.id === item.id}
              onclick={() => {
                selectedItemId = item.id;
              }}
              onkeydown={(e) => {
                if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  selectedItemId = item.id;
                }
              }}
            >
              {@render attachmentCard()}
            </div>
          {:else}
            {@render attachmentCard()}
          {/if}
        {/each}
      </div>

      {#if canConvert}
        <div class="flex justify-end">
          <Button
            variant="ghost"
            class="text-muted-foreground hover:text-foreground mr-1 h-auto items-end gap-1 p-0 text-xs leading-none hover:bg-transparent dark:hover:bg-transparent"
            disabled={probing || isUpdating}
            onclick={() => handlePickInputs(false)}
          >
            <HugeiconsIcon icon={Add01Icon} size={10} class="size-2.5" />
            add
          </Button>
        </div>
      {/if}
    </section>

    {#if canConvert && selectedItem.status !== "completed"}
      <section class="flex flex-col gap-3">
        {#if isBatch}
          <div class="flex items-center justify-between gap-2 text-xs">
            <span class="text-muted-foreground truncate">
              Preferences for <span class="text-foreground font-medium"
                >{selectedItem.media.fileName}</span
              >
            </span>
            <Button
              variant="ghost"
              class="text-xs"
              disabled={batch.busy}
              onclick={applySelectedToAll}
            >
              apply to all
            </Button>
          </div>
        {/if}

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div class="flex flex-col gap-1.5">
            <span class="text-muted-foreground text-xs font-medium">Output Format</span>
            <Select.Root
              type="single"
              bind:value={
                () => selectedItem.format, (v) => updateSelectedItem({ format: v as OutputFormat })
              }
              disabled={batch.busy}
            >
              <Select.Trigger class="w-full text-xs">
                {FORMAT_LABELS[selectedItem.format]}
              </Select.Trigger>
              <Select.Content>
                {#each Object.entries(FORMAT_LABELS) as [value, label]}
                  <Select.Item {value} {label} class="text-xs" />
                {/each}
              </Select.Content>
            </Select.Root>
          </div>

          <div class="flex flex-col gap-1.5">
            <span class="text-muted-foreground text-xs font-medium">Video Codec</span>
            <Select.Root
              type="single"
              bind:value={
                () => selectedItem.codec, (v) => updateSelectedItem({ codec: v as VideoCodec })
              }
              disabled={batch.busy}
            >
              <Select.Trigger class="w-full text-xs">
                {CODEC_LABELS[selectedItem.codec]}
              </Select.Trigger>
              <Select.Content>
                {#each availableCodecs as value}
                  <Select.Item {value} label={CODEC_LABELS[value]} class="text-xs" />
                {/each}
              </Select.Content>
            </Select.Root>
          </div>

          <div class="flex flex-col gap-1.5">
            <span class="text-muted-foreground text-xs font-medium">Tone Mapping</span>
            <Select.Root
              type="single"
              bind:value={
                () => selectedItem.toneMap,
                (v) => updateSelectedItem({ toneMap: v as ToneMapAlgorithm })
              }
              disabled={batch.busy}
            >
              <Select.Trigger class="w-full text-xs">
                {TONEMAP_LABELS[selectedItem.toneMap]}
              </Select.Trigger>
              <Select.Content>
                {#each Object.entries(TONEMAP_LABELS) as [value, label]}
                  <Select.Item {value} {label} class="text-xs" />
                {/each}
              </Select.Content>
            </Select.Root>
          </div>

          <div class="flex flex-col gap-1.5">
            <span class="text-muted-foreground text-xs font-medium">Quality</span>
            <Select.Root
              type="single"
              bind:value={
                () => selectedItem.quality,
                (v) => updateSelectedItem({ quality: v as QualityPreset })
              }
              disabled={batch.busy}
            >
              <Select.Trigger class="w-full text-xs">
                {QUALITY_LABELS[selectedItem.quality]}
              </Select.Trigger>
              <Select.Content>
                {#each Object.entries(QUALITY_LABELS) as [value, label]}
                  <Select.Item {value} {label} class="text-xs" />
                {/each}
              </Select.Content>
            </Select.Root>
          </div>

          <div class="flex flex-col gap-1.5 {isBatch ? '' : 'sm:col-span-2'}">
            <span class="text-muted-foreground text-xs font-medium">Encoder</span>
            <Select.Root
              type="single"
              bind:value={
                () => selectedItem.encoderPreference,
                (v) => updateSelectedItem({ encoderPreference: v as EncoderPreference })
              }
              disabled={batch.busy}
            >
              <Select.Trigger class="w-full text-xs">
                {selectedEncoderLabel}
              </Select.Trigger>
              <Select.Content>
                <Select.Item
                  value="auto"
                  label={compatibleHardwareEncoders[0]
                    ? `Auto (${compatibleHardwareEncoders[0].vendor})`
                    : "Auto (CPU)"}
                  class="text-xs"
                />
                {#each toolchain?.hardwareEncoders ?? [] as hw}
                  {const supported = $derived(
                    selectedItem.codec !== "prores" &&
                      (selectedItem.quality !== "lossless" || hw.backend === "nvenc") &&
                      (selectedItem.codec === "h265" ? Boolean(hw.h265) : Boolean(hw.h264)),
                  )}
                  <Select.Item
                    value={hw.backend}
                    label={`${hw.vendor}${hw.gpuName ? ` · ${hw.gpuName}` : ""}`}
                    disabled={!supported}
                    class="text-xs"
                  />
                {/each}
                <Select.Item
                  value="cpu"
                  label={`CPU · ${toolchain?.cpuName ?? "Software"}`}
                  class="text-xs"
                />
              </Select.Content>
            </Select.Root>
          </div>

          {#if isBatch}
            <div class="flex flex-col gap-1.5">
              <span class="text-muted-foreground text-xs font-medium">Batch Concurrency</span>
              <Select.Root type="single" bind:value={concurrency} disabled={batch.busy}>
                <Select.Trigger class="w-full text-xs">
                  {CONCURRENCY_LABELS[concurrency] ?? CONCURRENCY_LABELS["2"]}
                </Select.Trigger>
                <Select.Content>
                  {#each Object.entries(CONCURRENCY_LABELS) as [value, label]}
                    <Select.Item {value} {label} class="text-xs" />
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>
          {/if}
        </div>

        <div class="flex flex-col gap-1.5">
          <span class="text-muted-foreground text-xs font-medium">Output Path</span>
          <div class="flex items-center gap-2">
            <Input
              bind:value={
                () => selectedItem.outputPath, (v) => updateSelectedItem({ outputPath: v })
              }
              disabled={batch.busy}
              class="h-8 font-mono text-xs md:text-xs"
            />
            <Button
              variant="outline"
              size="icon"
              aria-label="Choose output folder"
              class="border-input hover:bg-muted/50 dark:bg-input/30 dark:hover:bg-input/50 bg-transparent bg-clip-border"
              disabled={batch.busy}
              onclick={handlePickOutputFolder}
            >
              <HugeiconsIcon icon={Folder01Icon} size={14} />
            </Button>
          </div>
        </div>
      </section>
    {/if}
  {/if}

  {#if errorMessage}
    <div
      class="border-destructive/40 bg-destructive/10 text-destructive flex items-start gap-2.5 rounded-lg border p-3.5 text-xs"
    >
      <HugeiconsIcon icon={AlertCircleIcon} size={16} class="mt-0.5 shrink-0" />
      <p class="min-w-0 flex-1 break-words whitespace-pre-wrap">{errorMessage}</p>
      <button
        type="button"
        aria-label="Dismiss error"
        class="cursor-pointer opacity-70 hover:opacity-100"
        onclick={() => {
          errorMessage = null;
        }}
      >
        <HugeiconsIcon icon={Cancel01Icon} size={14} />
      </button>
    </div>
  {/if}

  {#if queue.length > 0 && canConvert}
    <div class="flex items-center justify-end gap-2">
      <Button variant="ghost" size="icon" aria-label="Clear" onclick={handleReset}>
        <HugeiconsIcon icon={Cancel01Icon} size={14} />
      </Button>
      <Button
        class="px-3.5"
        disabled={queue.some((item) => item.status !== "completed" && !item.outputPath.trim()) ||
          installingToolchain ||
          probing ||
          isUpdating}
        onclick={handleConvert}
      >
        {batch.action === "retry"
          ? "Retry failed"
          : batch.action === "remaining"
            ? "Run remaining"
            : "Start"}
      </Button>
    </div>
  {/if}
</div>
