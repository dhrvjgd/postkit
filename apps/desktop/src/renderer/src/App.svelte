<script lang="ts">
  import {
    Add01Icon,
    AlertCircleIcon,
    Cancel01Icon,
    CheckmarkCircle02Icon,
    Download01Icon,
    Exchange01Icon,
    Folder01Icon,
    InformationCircleIcon,
    PlayIcon,
    ReplaceAllIcon,
  } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import type {
    AppUpdateState,
    BatchConvertResult,
    BatchItemInput,
    ConvertProgress,
    ConvertResult,
    EncoderPreference,
    HardwareEncoderInfo,
    InstallProgress,
    MediaInfo,
    OutputFormat,
    ProbeFileResult,
    QualityPreset,
    ToneMapAlgorithm,
    ToolchainStatus,
    VideoCodec,
  } from "@postkit/media/rpc";
  import { AlertDialog } from "bits-ui";
  import { ModeWatcher } from "mode-watcher";
  import { onMount } from "svelte";

  import { Attachment } from "#lib/components/ui/attachment/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import {
    desktopPlatform,
    desktopRpc,
    getPathForFile,
    isDesktopRuntime,
    onRpcMessage,
  } from "#lib/rpc.js";

  import faviconUrl from "./assets/favicon.svg";

  interface ItemConfig {
    format: OutputFormat;
    codec: VideoCodec;
    toneMap: ToneMapAlgorithm;
    quality: QualityPreset;
    encoderPreference: EncoderPreference;
  }

  interface QueueItem extends ItemConfig {
    id: string;
    media: MediaInfo;
    outputDir: string | null;
    outputPath: string;
    status: "queued" | "running" | "completed" | "failed" | "cancelled";
    progress: ConvertProgress | null;
    result: ConvertResult | null;
    error: string | null;
  }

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

  let toolchain = $state<ToolchainStatus | null>(null);
  let installProgress = $state<InstallProgress | null>(null);
  let installingToolchain = $state(false);
  let updateState = $state<AppUpdateState | null>(null);
  let updateDialogOpen = $state(false);

  let queue = $state<QueueItem[]>([]);
  let selectedItemId = $state<string | null>(null);
  let collapsedInfoIds = $state<Record<string, boolean>>({});
  let expandedInfoIds = $state<Record<string, boolean>>({});
  let concurrency = $state("2");

  let probing = $state(false);
  let dragging = $state(false);
  let activeJobId = $state<string | null>(null);
  let cancelling = $state(false);
  let batchResult = $state<BatchConvertResult | null>(null);
  let errorMessage = $state<string | null>(null);

  const isBatch = $derived(queue.length > 1);
  const toolchainReady = $derived(!isDesktopRuntime || Boolean(toolchain?.ready));
  const isUpdating = $derived(
    updateState?.phase === "downloading" || updateState?.phase === "installing",
  );
  const canDismissUpdateDialog = $derived(updateState?.phase === "error");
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
    if (total === 0) {
      return { percent: 0, completed: 0, running: 0, failed: 0 };
    }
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

  function normalizePathKey(filePath: string): string {
    const normalized = filePath.replace(/\\/g, "/");
    const isWindowsPath =
      desktopPlatform === "windows" || /^[A-Za-z]:\//.test(normalized) || filePath.includes("\\");
    return isWindowsPath ? normalized.toLowerCase() : normalized;
  }

  function buildOutputPath(
    inputPath: string,
    ext: OutputFormat,
    overrideDir: string | null,
    suffix = "",
  ): string {
    const normalized = inputPath.replace(/\\/g, "/");
    const lastSlash = normalized.lastIndexOf("/");
    const origDir =
      lastSlash === 0 ? inputPath.slice(0, 1) : lastSlash > 0 ? inputPath.slice(0, lastSlash) : "";
    const fileName = lastSlash >= 0 ? inputPath.slice(lastSlash + 1) : inputPath;
    const dot = fileName.lastIndexOf(".");
    const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
    const sep = inputPath.includes("\\") || overrideDir?.includes("\\") ? "\\" : "/";
    const rawDir = overrideDir ?? origDir;
    const targetDir =
      rawDir && rawDir !== "/" && !/^[A-Za-z]:[\\/]?$/.test(rawDir)
        ? rawDir.replace(/[\\/]+$/, "")
        : /^[A-Za-z]:$/.test(rawDir)
          ? `${rawDir}\\`
          : rawDir;
    const name = `${stem}_sdr${suffix}.${ext}`;
    if (!targetDir) return name;
    return targetDir.endsWith("\\") || targetDir.endsWith("/")
      ? `${targetDir}${name}`
      : `${targetDir}${sep}${name}`;
  }

  function replaceExtension(filePath: string, ext: OutputFormat): string {
    const normalized = filePath.replace(/\\/g, "/");
    const lastSlash = normalized.lastIndexOf("/");
    const lastDot = normalized.lastIndexOf(".");
    if (lastDot > lastSlash) {
      return `${filePath.slice(0, lastDot)}.${ext}`;
    }
    return `${filePath}.${ext}`;
  }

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

    return {
      ...item,
      codec: nextCodec,
      encoderPreference: nextPref,
    };
  }

  function updateSelectedItem(patch: Partial<QueueItem>) {
    if (!selectedItem || activeJobId) return;
    queue = queue.map((item) => {
      if (item.id !== selectedItem.id) return item;
      const merged: QueueItem = { ...item, ...patch };
      if (patch.format && patch.format !== item.format && !patch.outputPath) {
        merged.outputPath = replaceExtension(item.outputPath, patch.format);
      }
      return normalizeItemConfig(merged);
    });
  }

  function applySelectedToAll() {
    if (!selectedItem || activeJobId || queue.length < 2) return;
    const source = selectedItem;
    queue = queue.map((item) => {
      if (item.id === source.id) return item;
      return normalizeItemConfig({
        ...item,
        format: source.format,
        codec: source.codec,
        toneMap: source.toneMap,
        quality: source.quality,
        encoderPreference: source.encoderPreference,
        outputDir: source.outputDir,
        outputPath: buildOutputPath(item.media.filePath, source.format, source.outputDir),
      });
    });
  }

  function buildBatchInputs(): BatchItemInput[] {
    const usedOutputs = new Set<string>();
    return queue.map((item) => {
      let candidate =
        item.outputPath.trim() || buildOutputPath(item.media.filePath, item.format, item.outputDir);
      if (usedOutputs.has(normalizePathKey(candidate))) {
        let idx = 2;
        const normalized = candidate.replace(/\\/g, "/");
        const slash = normalized.lastIndexOf("/");
        const dot = normalized.lastIndexOf(".");
        const stem = dot > slash ? candidate.slice(0, dot) : candidate;
        const ext = dot > slash ? candidate.slice(dot) : `.${item.format}`;
        while (usedOutputs.has(normalizePathKey(`${stem}_${idx}${ext}`))) {
          idx++;
        }
        candidate = `${stem}_${idx}${ext}`;
      }
      usedOutputs.add(normalizePathKey(candidate));
      return {
        id: item.id,
        inputPath: item.media.filePath,
        outputPath: candidate,
        format: item.format,
        codec: item.codec,
        toneMap: item.toneMap,
        quality: item.quality,
        encoderPreference: item.encoderPreference,
      };
    });
  }

  function formatBytes(bytes: number): string {
    if (!bytes) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    let val = bytes;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx++;
    }
    return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
  }

  function formatDuration(seconds: number): string {
    if (!seconds || !Number.isFinite(seconds)) return "0:00";
    const total = Math.floor(seconds);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
  }

  function formatBitrate(bps: number | null): string | null {
    if (!bps || !Number.isFinite(bps)) return null;
    if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
    return `${Math.round(bps / 1000)} kbps`;
  }

  function formatCapturedAt(raw: string | null): string | null {
    if (!raw) return null;
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return raw;
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(d);
  }

  function formatAudioChannels(channels: number | null): string | null {
    if (!channels) return null;
    if (channels === 1) return "Mono";
    if (channels === 2) return "Stereo";
    if (channels === 6) return "5.1";
    if (channels === 8) return "7.1";
    return `${channels}ch`;
  }

  interface VideoSpecField {
    label: string;
    value: string;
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
    if (rw <= 32 && rh <= 32) {
      return `${rw}:${rh}`;
    }
    return `${(width / height).toFixed(2)}:1`;
  }

  function getVideoSpecs(media: MediaInfo): VideoSpecField[] {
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

    const specs: VideoSpecField[] = [
      {
        label: "Resolution",
        value: `${media.width}×${media.height}${media.fps ? ` · ${media.fps} fps` : ""}`,
      },
      {
        label: "Format",
        value: media.containerFormat ?? "—",
      },
      {
        label: "Size",
        value: formatBytes(media.fileSizeBytes),
      },
      {
        label: "Video",
        value: videoParts.join(" · "),
      },
      {
        label: "Bitrate",
        value: formatBitrate(media.videoBitrateBps ?? media.bitrateBps) ?? "—",
      },
      {
        label: "Duration",
        value: formatDuration(media.durationSeconds),
      },
      {
        label: "Color",
        value: colorParts.join(" · "),
      },
      {
        label: "Aspect Ratio",
        value: formatAspectRatio(media.width, media.height) ?? "—",
      },
      {
        label: "Audio",
        value: audioValue,
      },
    ];

    if (media.device) {
      specs.push({ label: "Device", value: media.device });
    }
    const captured = formatCapturedAt(media.capturedAt);
    if (captured) {
      specs.push({ label: "Captured", value: captured });
    }

    return specs;
  }

  function hdrBadgeLabel(info: MediaInfo): string {
    if (info.dolbyVisionProfile !== null) {
      return `Dolby Vision · P${info.dolbyVisionProfile}`;
    }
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
    if (item.status === "failed") {
      return "Failed";
    }
    if (item.status === "cancelled") {
      return "Cancelled";
    }
    if (isBatch) {
      const enc =
        item.encoderPreference === "auto"
          ? "Auto"
          : item.encoderPreference === "cpu"
            ? "CPU"
            : item.encoderPreference.toUpperCase();
      return `${FORMAT_LABELS[item.format]} · ${CODEC_LABELS[item.codec]} · ${QUALITY_LABELS[item.quality]} · ${enc}`;
    }
    return undefined;
  }

  function appendProbedMedia(infos: MediaInfo[], replaceAll = false) {
    if (infos.length === 0) return;
    batchResult = null;
    errorMessage = null;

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
      const pathKey = normalizePathKey(info.filePath);
      if (existingPaths.has(pathKey)) continue;
      existingPaths.add(pathKey);
      additions.push(
        normalizeItemConfig({
          id: crypto.randomUUID(),
          media: info,
          ...defaults,
          outputDir: null,
          outputPath: buildOutputPath(info.filePath, defaults.format, null),
          status: "queued",
          progress: null,
          result: null,
          error: null,
        }),
      );
    }

    if (replaceAll) {
      queue = additions;
      selectedItemId = additions[0]?.id ?? null;
      collapsedInfoIds = {};
      expandedInfoIds = {};
    } else if (additions.length > 0) {
      queue = [...queue, ...additions];
      if (!selectedItemId) {
        selectedItemId = additions[0]?.id ?? null;
      }
    }
  }

  async function refreshToolchain() {
    if (!isDesktopRuntime) return;
    try {
      toolchain = await desktopRpc.getToolchainStatus();
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleInstallToolchain() {
    if (!isDesktopRuntime || installingToolchain) return;
    installingToolchain = true;
    errorMessage = null;
    try {
      toolchain = await desktopRpc.ensureToolchain();
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      installProgress = null;
      installingToolchain = false;
    }
  }

  function handleProbeResults(results: ProbeFileResult[], replaceAll = false) {
    const validMedia: MediaInfo[] = [];
    const rejected: Array<Extract<ProbeFileResult, { ok: false }>> = [];

    for (const entry of results) {
      if (entry.ok) {
        validMedia.push(entry.media);
      } else {
        rejected.push(entry);
      }
    }

    if (validMedia.length > 0) {
      appendProbedMedia(validMedia, replaceAll);
    }

    if (rejected.length === 1 && rejected[0]) {
      errorMessage = `${rejected[0].fileName}: ${rejected[0].message}`;
    } else if (rejected.length > 1) {
      const names = rejected
        .slice(0, 3)
        .map((r) => r.fileName)
        .join(", ");
      const suffix = rejected.length > 3 ? ` +${rejected.length - 3} more` : "";
      errorMessage = `${rejected.length} files skipped (unsupported or unreadable): ${names}${suffix}`;
    }
  }

  async function handlePickInputs(replaceAll = false) {
    if (!isDesktopRuntime || !toolchainReady || probing || activeJobId || isUpdating) return;
    errorMessage = null;
    probing = true;
    try {
      const picked = await desktopRpc.pickInputFiles();
      handleProbeResults(picked, replaceAll);
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      probing = false;
    }
  }

  async function handleDrop(event: DragEvent) {
    event.preventDefault();
    dragging = false;
    if (!isDesktopRuntime || !toolchainReady || probing || activeJobId || isUpdating) return;

    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length === 0) return;

    const filePaths = files
      .map((file) => getPathForFile(file))
      .filter((path): path is string => Boolean(path));

    if (filePaths.length === 0) {
      errorMessage = "Drag-and-drop path is unavailable. Click to select files.";
      return;
    }

    errorMessage = null;
    probing = true;
    try {
      const probed = await desktopRpc.probeFiles({ filePaths });
      handleProbeResults(probed, Boolean(batchResult));
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      probing = false;
    }
  }

  async function handlePickOutputFolder() {
    if (!isDesktopRuntime || !selectedItem || activeJobId) return;
    try {
      const rawParent = selectedItem.media.filePath.replace(/[\\/][^\\/]+$/, "");
      const startFrom =
        selectedItem.outputDir ?? (/^[A-Za-z]:$/.test(rawParent) ? `${rawParent}\\` : rawParent);
      const folder = await desktopRpc.pickOutputFolder({
        startingFolder: startFrom,
      });
      if (folder) {
        updateSelectedItem({
          outputDir: folder,
          outputPath: buildOutputPath(selectedItem.media.filePath, selectedItem.format, folder),
        });
      }
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  function removeItem(id: string) {
    if (activeJobId) return;
    queue = queue.filter((item) => item.id !== id);
    const { [id]: _, ...remainingCollapsed } = collapsedInfoIds;
    collapsedInfoIds = remainingCollapsed;
    const { [id]: __, ...remainingExpanded } = expandedInfoIds;
    expandedInfoIds = remainingExpanded;
    if (selectedItemId === id) {
      selectedItemId = queue[0]?.id ?? null;
    }
    if (queue.length === 0) {
      batchResult = null;
    }
  }

  function handleToggleInfo(id: string) {
    if (isBatch) {
      expandedInfoIds = {
        ...expandedInfoIds,
        [id]: !expandedInfoIds[id],
      };
      return;
    }
    collapsedInfoIds = {
      ...collapsedInfoIds,
      [id]: !collapsedInfoIds[id],
    };
  }

  async function handleConvert() {
    if (!isDesktopRuntime || queue.length === 0 || activeJobId || isUpdating) return;
    errorMessage = null;
    batchResult = null;

    if (toolchain && !toolchain.ready) {
      await handleInstallToolchain();
      if (!toolchain?.ready) return;
    }

    queue = queue.map((item) => ({
      ...item,
      status: "queued",
      progress: null,
      result: null,
      error: null,
    }));

    try {
      const items = buildBatchInputs();
      const { jobId } = await desktopRpc.startBatchConversion({
        items,
        concurrency: Number(concurrency) || 2,
      });
      activeJobId = jobId;
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleCancel() {
    if (!isDesktopRuntime || !activeJobId || cancelling) return;
    cancelling = true;
    const jobId = activeJobId;
    try {
      await desktopRpc.cancelConversion({ jobId });
      if (activeJobId === jobId) {
        activeJobId = null;
        queue = queue.map((item) =>
          item.status === "queued" || item.status === "running"
            ? { ...item, status: "cancelled", progress: null }
            : item,
        );
      }
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      cancelling = false;
    }
  }

  function handleReset() {
    if (activeJobId) return;
    queue = [];
    selectedItemId = null;
    collapsedInfoIds = {};
    expandedInfoIds = {};
    batchResult = null;
    errorMessage = null;
  }

  function updateItem(id: string, patch: Partial<QueueItem>) {
    queue = queue.map((item) => (item.id === id ? { ...item, ...patch } : item));
  }

  async function refreshUpdateState() {
    if (!isDesktopRuntime) return;
    try {
      const state = await desktopRpc.getUpdateState();
      updateState = state;
      if (state.phase === "downloading" || state.phase === "installing") {
        updateDialogOpen = true;
      }
    } catch {
      // Ignore background update check errors.
    }
  }

  async function handleStartUpdate() {
    if (!isDesktopRuntime || activeJobId || isUpdating) return;
    updateDialogOpen = true;
    try {
      const next = await desktopRpc.downloadAndInstallUpdate();
      updateState = next;
      if (next.phase !== "downloading" && next.phase !== "installing" && next.phase !== "error") {
        updateDialogOpen = false;
      }
    } catch (err) {
      updateState = {
        configured: updateState?.configured ?? true,
        currentVersion: updateState?.currentVersion ?? "",
        phase: "error",
        availableVersion: updateState?.availableVersion,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  onMount(() => {
    void refreshToolchain();
    void refreshUpdateState();

    const unsubs = [
      onRpcMessage("toolchainProgress", (p) => {
        installProgress = p;
      }),
      onRpcMessage("appUpdateState", (nextState) => {
        updateState = nextState;
        if (nextState.phase === "downloading" || nextState.phase === "installing") {
          updateDialogOpen = true;
        }
      }),
      onRpcMessage("batchItemStart", ({ jobId, itemId }) => {
        if (jobId === activeJobId) {
          updateItem(itemId, { status: "running", progress: null, error: null });
        }
      }),
      onRpcMessage("batchItemProgress", ({ jobId, itemId, ...progress }) => {
        if (jobId === activeJobId) {
          updateItem(itemId, { status: "running", progress });
        }
      }),
      onRpcMessage("batchItemComplete", ({ jobId, itemId, ...res }) => {
        if (jobId === activeJobId) {
          updateItem(itemId, { status: "completed", progress: null, result: res });
        }
      }),
      onRpcMessage("batchItemError", ({ jobId, itemId, message }) => {
        if (jobId === activeJobId) {
          updateItem(itemId, { status: "failed", progress: null, error: message });
        }
      }),
      onRpcMessage("batchComplete", ({ jobId, ...res }) => {
        if (jobId === activeJobId) {
          activeJobId = null;
          cancelling = false;
          batchResult = res;
        }
      }),
      onRpcMessage("batchCancelled", ({ jobId }) => {
        if (jobId === activeJobId) {
          activeJobId = null;
          cancelling = false;
          queue = queue.map((item) =>
            item.status === "queued" || item.status === "running"
              ? { ...item, status: "cancelled", progress: null }
              : item,
          );
        }
      }),
    ];

    return () => {
      for (const unsub of unsubs) unsub();
    };
  });
</script>

<ModeWatcher defaultMode="dark" />

<main
  class="mx-auto flex min-h-screen w-full max-w-2xl flex-col gap-5 px-6 py-6"
  ondragover={(e) => {
    e.preventDefault();
    if (!toolchainReady || probing || activeJobId || isUpdating) return;
    dragging = true;
  }}
  ondragleave={(e) => {
    if (e.currentTarget === e.target) {
      dragging = false;
    }
  }}
  ondrop={handleDrop}
>
  <!-- Header -->
  <header class="flex items-start justify-between gap-3">
    <div class="flex items-center gap-2.5">
      <img src={faviconUrl} alt="PostKit logo" class="size-8 shrink-0" />
      <div>
        <div class="flex items-center gap-2">
          <h1 class="text-base font-semibold tracking-tight">PostKit</h1>
          <span
            class="border-border bg-secondary text-secondary-foreground rounded-md border px-1.5 py-0.5 text-[11px] font-medium"
          >
            HDR → SDR
          </span>
        </div>
        <p class="text-muted-foreground text-xs">Convert HDR videos to SDR</p>
      </div>
    </div>
  </header>

  {#if updateState && (updateState.phase === "available" || updateState.phase === "downloading" || updateState.phase === "installing")}
    <div
      class="border-border bg-card flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5"
    >
      <div class="min-w-0">
        <p class="text-foreground text-xs font-medium">
          Update available{updateState.availableVersion
            ? ` · v${updateState.availableVersion}`
            : ""}
        </p>
        <p class="text-muted-foreground text-xs">A new version of PostKit is ready to install.</p>
      </div>
      <Button disabled={Boolean(activeJobId) || isUpdating} onclick={handleStartUpdate}>
        <HugeiconsIcon icon={Download01Icon} size={14} />
        {isUpdating ? "Updating..." : "Update"}
      </Button>
    </div>
  {/if}

  {#if !isDesktopRuntime}
    <div
      class="border-border bg-card text-muted-foreground flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-xs"
    >
      <HugeiconsIcon icon={AlertCircleIcon} size={15} />
      <span
        >Previewing outside the desktop app. File dialogs and FFmpeg run inside the desktop shell.</span
      >
    </div>
  {/if}

  {#if installProgress && toolchainReady}
    <div class="border-border bg-card rounded-lg border p-3.5">
      <div class="flex items-center justify-between text-xs">
        <span class="font-medium">{installProgress.message}</span>
        {#if installProgress.percent !== undefined}
          <span class="text-muted-foreground tabular-nums">{installProgress.percent}%</span>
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

  <!-- FFmpeg Setup Gate / Source Video Selector / Batch Queue -->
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
          PostKit needs FFmpeg and FFprobe to inspect and convert HDR videos. Set them up once to
          continue.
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
      <Button disabled={installingToolchain || isUpdating} onclick={handleInstallToolchain}>
        <HugeiconsIcon icon={Download01Icon} size={14} />
        {installingToolchain ? "Setting up FFmpeg..." : "Setup FFmpeg"}
      </Button>
    </div>
  {:else if queue.length === 0}
    <button
      type="button"
      class="group flex cursor-pointer flex-col items-center justify-center gap-3 rounded-lg border border-dashed px-6 py-12 text-center transition-colors disabled:cursor-not-allowed {dragging
        ? 'border-primary bg-primary/5'
        : 'border-border bg-card/50 hover:border-foreground/30 hover:bg-card'}"
      disabled={probing || isUpdating}
      onclick={() => handlePickInputs(true)}
    >
      <div
        class="border-border bg-background text-muted-foreground group-hover:text-foreground flex size-11 items-center justify-center rounded-full border transition-colors"
      >
        <HugeiconsIcon icon={ReplaceAllIcon} size={20} />
      </div>
      <div class="space-y-1">
        <p class="text-sm font-medium">
          {probing ? "Inspecting videos..." : "Select HDR videos"}
        </p>
        <p class="text-muted-foreground text-xs">
          Any video format — pick one or multiple files, or drop them here
        </p>
      </div>
    </button>
  {:else if selectedItem}
    <!-- Queue List -->
    <section class="flex flex-col gap-2">
      {#if isBatch}
        {#if activeJobId}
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
                  disabled={cancelling}
                  onclick={handleCancel}
                >
                  <HugeiconsIcon icon={Cancel01Icon} size={14} />
                  {cancelling ? "Cancelling..." : "Cancel"}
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
        {:else if batchResult}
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
                Batch finished: {batchResult.completedCount} converted{#if batchResult.failedCount > 0},
                  {batchResult.failedCount} failed{/if}
              </span>
              <span class="text-muted-foreground">
                · {(batchResult.durationMs / 1000).toFixed(1)}s
              </span>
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
            !item.media.isHdr && !activeJobId && item.status !== "completed"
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
            Boolean(activeJobId) &&
              (item.status === "running" || (!isBatch && item.status === "queued")),
          )}
          {const showSingleCompleted = $derived(
            !isBatch && Boolean(batchResult) && item.status === "completed" && Boolean(item.result),
          )}
          {const showSingleFailed = $derived(
            !isBatch && Boolean(batchResult) && item.status === "failed",
          )}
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
                        disabled={cancelling}
                        onclick={(e: MouseEvent) => {
                          e.stopPropagation();
                          void handleCancel();
                        }}
                      >
                        <HugeiconsIcon icon={Cancel01Icon} size={14} />
                        {cancelling ? "Cancelling..." : "Cancel"}
                      </Button>
                    {/if}
                  </div>
                </div>
              {/if}
              {#if showSingleCompleted && item.result}
                {const res = $derived(item.result)}
                <div class="flex flex-col gap-2 pt-0.5">
                  <p
                    class="text-muted-foreground truncate font-mono text-[11px]"
                    title={res.outputPath}
                  >
                    {res.outputPath}
                  </p>
                  <div class="flex items-center justify-between gap-2">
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
                    <div class="flex items-center gap-2">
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

          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <!-- svelte-ignore a11y_click_events_have_key_events -->
          <div
            class={isBatch ? "cursor-pointer" : ""}
            onclick={() => {
              selectedItemId = item.id;
            }}
          >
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
                  <Button
                    variant="outline"
                    size="icon"
                    title="Show in Folder"
                    aria-label="Show in Folder"
                    onclick={(e: MouseEvent) => {
                      e.stopPropagation();
                      if (item.result) {
                        void desktopRpc.revealFile({ filePath: item.result.outputPath });
                      }
                    }}
                  >
                    <HugeiconsIcon icon={Folder01Icon} size={14} />
                  </Button>
                  <Button
                    variant="secondary"
                    size="icon"
                    title="Open Video"
                    aria-label="Open Video"
                    onclick={(e: MouseEvent) => {
                      e.stopPropagation();
                      if (item.result) {
                        void desktopRpc.openFile({ filePath: item.result.outputPath });
                      }
                    }}
                  >
                    <HugeiconsIcon icon={PlayIcon} size={14} />
                  </Button>
                {:else if !activeJobId && !batchResult}
                  {#if !isBatch}
                    <Button
                      variant="ghost"
                      class="text-muted-foreground hover:text-foreground h-max w-max p-1"
                      title="Replace video"
                      aria-label="Replace video"
                      disabled={probing || isUpdating}
                      onclick={(e: MouseEvent) => {
                        e.stopPropagation();
                        void handlePickInputs(true);
                      }}
                    >
                      <HugeiconsIcon icon={Exchange01Icon} size={14} />
                    </Button>
                  {:else}
                    <Button
                      variant="ghost"
                      class="text-muted-foreground hover:text-foreground h-max w-max p-1"
                      onclick={(e: MouseEvent) => {
                        e.stopPropagation();
                        removeItem(item.id);
                      }}
                    >
                      <HugeiconsIcon icon={Cancel01Icon} size={14} />
                    </Button>
                  {/if}
                {/if}
              {/snippet}
            </Attachment>
          </div>
        {/each}
      </div>

      {#if !activeJobId && !batchResult}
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

    {#if !activeJobId && !batchResult}
      <!-- Selected File Options -->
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
              disabled={Boolean(activeJobId)}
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
              disabled={Boolean(activeJobId)}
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
              disabled={Boolean(activeJobId)}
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
              disabled={Boolean(activeJobId)}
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
              disabled={Boolean(activeJobId)}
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
              disabled={Boolean(activeJobId)}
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
              <Select.Root type="single" bind:value={concurrency} disabled={Boolean(activeJobId)}>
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

        <!-- Output Path for Selected File -->
        <div class="flex flex-col gap-1.5">
          <span class="text-muted-foreground text-xs font-medium">Output Path</span>
          <div class="flex items-center gap-2">
            <Input
              bind:value={
                () => selectedItem.outputPath, (v) => updateSelectedItem({ outputPath: v })
              }
              disabled={Boolean(activeJobId)}
              class="h-8 font-mono text-xs md:text-xs"
            />
            <Button
              variant="outline"
              size="icon"
              aria-label="Choose output folder"
              class="border-input hover:bg-muted/50 dark:bg-input/30 dark:hover:bg-input/50 bg-transparent bg-clip-border"
              disabled={Boolean(activeJobId)}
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

  <!-- Action Bar -->
  {#if queue.length > 0 && !activeJobId && !batchResult}
    <div class="flex items-center justify-end gap-2">
      <Button variant="ghost" size="icon" aria-label="Clear" onclick={handleReset}>
        <HugeiconsIcon icon={Cancel01Icon} size={14} />
      </Button>
      <Button
        class="px-3.5"
        disabled={queue.some((item) => !item.outputPath.trim()) ||
          installingToolchain ||
          isUpdating}
        onclick={handleConvert}
      >
        Start
      </Button>
    </div>
  {/if}
</main>

<AlertDialog.Root
  open={updateDialogOpen}
  onOpenChange={(next) => {
    if (!next && !canDismissUpdateDialog) return;
    updateDialogOpen = next;
  }}
>
  <AlertDialog.Portal>
    <AlertDialog.Overlay
      class="bg-background/80 data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 fixed inset-0 z-50 backdrop-blur-xs"
    />
    <AlertDialog.Content
      interactOutsideBehavior="ignore"
      onEscapeKeydown={(e) => {
        if (!canDismissUpdateDialog) e.preventDefault();
      }}
      onInteractOutside={(e) => {
        if (!canDismissUpdateDialog) e.preventDefault();
      }}
      class="border-border bg-card text-card-foreground data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 fixed top-1/2 left-1/2 z-50 flex w-full max-w-sm -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-xl border p-5 shadow-lg outline-none"
    >
      <div class="flex flex-col gap-1">
        <AlertDialog.Title class="text-foreground text-sm font-semibold">
          {#if updateState?.phase === "error"}
            Update Failed
          {:else if updateState?.phase === "installing"}
            Restarting PostKit...
          {:else}
            Downloading Update{updateState?.availableVersion
              ? ` · v${updateState.availableVersion}`
              : ""}
          {/if}
        </AlertDialog.Title>
        <AlertDialog.Description class="text-muted-foreground text-xs">
          {#if updateState?.phase === "error"}
            {updateState.error ?? "Could not download or apply the update."}
          {:else if updateState?.phase === "installing"}
            {updateState.message ?? "Installing update and restarting automatically..."}
          {:else}
            {updateState?.message ??
              "Downloading update package... PostKit will restart automatically once complete."}
          {/if}
        </AlertDialog.Description>
      </div>

      {#if updateState?.phase !== "error"}
        {const hasPercent = $derived(updateState?.percent !== undefined)}
        {const pct = $derived(Math.min(100, Math.max(0, updateState?.percent ?? 0)))}
        <div class="flex flex-col gap-2">
          <div class="bg-secondary h-1.5 w-full overflow-hidden rounded-full">
            {#if hasPercent || updateState?.phase === "installing"}
              <div
                class="bg-primary h-full transition-all duration-150"
                style:width={`${updateState?.phase === "installing" ? 100 : pct}%`}
              ></div>
            {:else}
              <div class="bg-primary h-full w-1/3 animate-pulse rounded-full"></div>
            {/if}
          </div>
          <div class="text-muted-foreground flex items-center justify-between text-xs tabular-nums">
            <span>
              {#if updateState?.bytesDownloaded !== undefined && updateState?.totalBytes}
                {formatBytes(updateState.bytesDownloaded)} / {formatBytes(updateState.totalBytes)}
              {:else if updateState?.phase === "installing"}
                Applying update...
              {:else}
                Downloading...
              {/if}
            </span>
            {#if hasPercent || updateState?.phase === "installing"}
              <span class="text-foreground font-medium">
                {(updateState?.phase === "installing" ? 100 : pct).toFixed(1)}%
              </span>
            {/if}
          </div>
        </div>
      {:else}
        <div class="flex items-center justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            onclick={() => {
              updateDialogOpen = false;
              if (updateState) {
                updateState = { ...updateState, phase: "available", error: undefined };
              }
            }}
          >
            Close
          </Button>
          <Button size="sm" onclick={handleStartUpdate}>Retry</Button>
        </div>
      {/if}
    </AlertDialog.Content>
  </AlertDialog.Portal>
</AlertDialog.Root>
