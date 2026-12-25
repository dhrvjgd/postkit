<script lang="ts">
  import {
    Add01Icon,
    AlertCircleIcon,
    Cancel01Icon,
    CheckmarkCircle02Icon,
    Copy01Icon,
    Delete02Icon,
    Download01Icon,
    FileAudioIcon,
    Folder01Icon,
    InformationCircleIcon,
    Mic01Icon,
    Search01Icon,
    Video01Icon,
  } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import type {
    CaptionMode,
    InstallProgress,
    MediaInfo,
    ParsedTranscriptFile,
    PremiereProject,
    ProbeFileResult,
    ToolchainStatus,
    TranscribeDeviceId,
    TranscribeProgress,
    TranscribeResult,
    TranscribeStatus,
    TranscriptOutputFormat,
    WhisperModelId,
  } from "@postkit/media/rpc";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";

  import PremiereButton from "#lib/components/PremiereButton.svelte";
  import { Attachment } from "#lib/components/ui/attachment/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { ScrollArea } from "#lib/components/ui/scroll-area/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import {
    dirNameOf,
    formatBytes,
    formatDuration,
    formatTimestampMs,
    normalizePathKey,
  } from "#lib/format.js";
  import { loadPreferences, savePreferences } from "#lib/preferences.js";
  import { autoSendToPremiere } from "#lib/premiere.svelte.js";
  import { desktopRpc, isDesktopRuntime, onRpcMessage } from "#lib/rpc.js";

  interface QueueItem {
    id: string;
    media: MediaInfo;
    premiereProject?: PremiereProject;
    status: "queued" | "running" | "completed" | "failed" | "cancelled";
    progress: TranscribeProgress | null;
    result: TranscribeResult | null;
    error: string | null;
  }

  interface Props {
    toolchain: ToolchainStatus | null;
    toolchainReady: boolean;
    isUpdating: boolean;
    onInstallToolchain: () => Promise<void>;
    onActiveJobChange: (running: boolean) => void;
  }

  let { toolchain, toolchainReady, isUpdating, onInstallToolchain, onActiveJobChange }: Props =
    $props();

  const LANGUAGE_OPTIONS = [
    { value: "auto", label: "Auto-detect" },
    { value: "en", label: "English" },
    { value: "hi", label: "Hindi" },
    { value: "es", label: "Spanish" },
    { value: "fr", label: "French" },
    { value: "de", label: "German" },
    { value: "ja", label: "Japanese" },
    { value: "zh", label: "Chinese" },
    { value: "pt", label: "Portuguese" },
    { value: "it", label: "Italian" },
    { value: "ko", label: "Korean" },
    { value: "ar", label: "Arabic" },
    { value: "ru", label: "Russian" },
  ];

  const ALL_FORMATS: TranscriptOutputFormat[] = ["srt", "vtt", "txt", "json"];

  const CAPTION_MODE_OPTIONS: Array<{ value: CaptionMode; label: string }> = [
    { value: "standard", label: "Standard" },
    { value: "short", label: "Short lines" },
    { value: "word", label: "Word by word" },
  ];

  const PREFS_KEY = "postkit:prefs:transcribe";

  interface TranscribePrefs {
    [key: string]: unknown;
    selectedModelId: WhisperModelId;
    selectedDevice: TranscribeDeviceId;
    language: string;
    captionMode: CaptionMode;
    tightWordSync: boolean;
    gapless: boolean;
    translateToEnglish: boolean;
    outputFormats: TranscriptOutputFormat[];
    outputDir: string | null;
  }

  const savedPrefs = loadPreferences<TranscribePrefs>(PREFS_KEY, {
    selectedModelId: "large-v3-turbo-q5_0",
    selectedDevice: "auto",
    language: "auto",
    captionMode: "standard",
    tightWordSync: false,
    gapless: false,
    translateToEnglish: false,
    outputFormats: ["srt", "txt"],
    outputDir: null,
  });

  const VALID_MODEL_IDS = new Set<WhisperModelId>([
    "large-v3-turbo-q5_0",
    "hindi2hinglish-apex-q8_0",
  ]);

  const initialFormats = Array.isArray(savedPrefs.outputFormats)
    ? savedPrefs.outputFormats.filter((f): f is TranscriptOutputFormat => ALL_FORMATS.includes(f))
    : [];

  let status = $state<TranscribeStatus | null>(null);
  let setupProgress = $state<InstallProgress | null>(null);
  let settingUp = $state(false);
  let downloadTarget = $state<"binary" | "model" | "aligner" | null>(null);
  let deleting = $state(false);
  let deleteConfirmDialogOpen = $state(false);
  let deleteAlignerDialogOpen = $state(false);

  let selectedModelId = $state<WhisperModelId>(
    VALID_MODEL_IDS.has(savedPrefs.selectedModelId)
      ? savedPrefs.selectedModelId
      : "large-v3-turbo-q5_0",
  );
  const VALID_DEVICE_IDS = new Set<TranscribeDeviceId>(["auto", "gpu", "cpu"]);
  let selectedDevice = $state<TranscribeDeviceId>(
    VALID_DEVICE_IDS.has(savedPrefs.selectedDevice) ? savedPrefs.selectedDevice : "auto",
  );
  let language = $state(typeof savedPrefs.language === "string" ? savedPrefs.language : "auto");
  let captionMode = $state<CaptionMode>(
    CAPTION_MODE_OPTIONS.some((m) => m.value === savedPrefs.captionMode)
      ? savedPrefs.captionMode
      : "standard",
  );
  let tightWordSync = $state(Boolean(savedPrefs.tightWordSync));
  let gapless = $state(Boolean(savedPrefs.gapless));
  let translateToEnglish = $state(Boolean(savedPrefs.translateToEnglish));
  let outputFormats = $state<TranscriptOutputFormat[]>(
    initialFormats.length > 0 ? initialFormats : ["srt", "txt"],
  );
  let outputDir = $state<string | null>(
    typeof savedPrefs.outputDir === "string" && savedPrefs.outputDir.trim()
      ? savedPrefs.outputDir
      : null,
  );

  let queue = $state<QueueItem[]>([]);
  let activeViewerItemId = $state<string | null>(null);
  let standaloneTranscript = $state<ParsedTranscriptFile | null>(null);
  let transcriptDialogOpen = $state(false);
  let modelInfoDialogOpen = $state(false);
  let languageSearchQuery = $state("");
  let searchQuery = $state("");
  let copiedHint = $state<string | null>(null);

  let probing = $state(false);
  let activeJobId = $state<string | null>(null);
  let cancelling = $state(false);
  const repeatBatch = $derived(!queue.some((item) => item.status === "queued"));
  let errorMessage = $state<string | null>(null);

  $effect(() => {
    onActiveJobChange(Boolean(activeJobId));
  });

  $effect(() => {
    if (selectedModel?.supportsTranslation === false && translateToEnglish) {
      translateToEnglish = false;
    }
  });

  $effect(() => {
    savePreferences<TranscribePrefs>(PREFS_KEY, {
      selectedModelId,
      selectedDevice,
      language,
      captionMode,
      tightWordSync,
      gapless,
      translateToEnglish,
      outputFormats: [...outputFormats],
      outputDir,
    });
  });

  const deviceOptions = $derived(status?.devices ?? []);
  const selectedDeviceOption = $derived(
    deviceOptions.find((d) => d.id === selectedDevice) ?? deviceOptions[0] ?? null,
  );
  const selectedModel = $derived(
    status?.models.find((m) => m.id === selectedModelId) ?? status?.models[0] ?? null,
  );
  const aligner = $derived(status?.aligner ?? null);
  const alignerReady = $derived(
    !tightWordSync || (Boolean(aligner?.installed) && aligner?.binaryReady !== false),
  );
  const modelReady = $derived(Boolean(selectedModel?.installed));
  const binaryReady = $derived(Boolean(status?.binaryReady));
  const toolReady = $derived(toolchainReady && binaryReady && modelReady && alignerReady);

  const viewedItem = $derived(queue.find((q) => q.id === activeViewerItemId && q.result) ?? null);

  const activeTranscript = $derived.by(() => {
    if (viewedItem?.result) {
      return {
        title: viewedItem.media.fileName,
        segments: viewedItem.result.segments,
        text: viewedItem.result.text,
        language: viewedItem.result.language,
        captionMode: viewedItem.result.captionMode,
        outputPaths: viewedItem.result.outputPaths,
      };
    }
    if (standaloneTranscript) {
      return {
        title: standaloneTranscript.fileName,
        segments: standaloneTranscript.segments,
        text: standaloneTranscript.text,
        language: standaloneTranscript.language ?? standaloneTranscript.format.toUpperCase(),
        captionMode: standaloneTranscript.captionMode,
        outputPaths: {
          [standaloneTranscript.format]: standaloneTranscript.filePath,
        } as Partial<Record<TranscriptOutputFormat, string>>,
      };
    }
    return null;
  });

  function openTranscript(itemId: string) {
    standaloneTranscript = null;
    activeViewerItemId = itemId;
    searchQuery = "";
    transcriptDialogOpen = true;
  }

  function isTranscriptPath(filePath: string): boolean {
    return /\.(srt|vtt|txt|json)$/i.test(filePath);
  }

  async function openTranscriptFile(filePath: string) {
    if (!isDesktopRuntime) return;
    errorMessage = null;
    try {
      const parsed = await desktopRpc.readTranscriptFile({ filePath });
      activeViewerItemId = null;
      standaloneTranscript = parsed;
      searchQuery = "";
      transcriptDialogOpen = true;
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  const filteredLanguages = $derived.by(() => {
    const list = selectedModel?.supportedLanguages ?? [];
    const q = languageSearchQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (lang) => lang.name.toLowerCase().includes(q) || lang.code.toLowerCase().includes(q),
    );
  });

  const filteredSegments = $derived.by(() => {
    const segs = activeTranscript?.segments ?? [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return segs;
    return segs.filter((s) => s.text.toLowerCase().includes(q));
  });

  export async function refreshStatus() {
    if (!isDesktopRuntime) return;
    try {
      const next = await desktopRpc.getTranscribeStatus();
      status = next;
      const installed = next.models.find((m) => m.installed);
      if (installed && !next.models.some((m) => m.id === selectedModelId && m.installed)) {
        selectedModelId = installed.id;
      }
      if (
        Array.isArray(next.devices) &&
        !next.devices.some((d) => d.id === selectedDevice && d.available)
      ) {
        selectedDevice = next.defaultDevice ?? "auto";
      }
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleSetupBinary() {
    if (!isDesktopRuntime || settingUp) return;
    settingUp = true;
    downloadTarget = "binary";
    errorMessage = null;
    try {
      status = await desktopRpc.ensureWhisperBinary();
      toast.success("whisper.cpp installed");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errorMessage = msg;
      toast.error(msg);
    } finally {
      setupProgress = null;
      downloadTarget = null;
      settingUp = false;
    }
  }

  async function handleDownloadModel(modelId: WhisperModelId = selectedModelId) {
    if (!isDesktopRuntime || settingUp || deleting) return;
    settingUp = true;
    downloadTarget = "model";
    errorMessage = null;
    try {
      status = await desktopRpc.downloadWhisperModel({ modelId });
      const label = status.models.find((m) => m.id === modelId)?.label ?? "Model";
      toast.success(`${label} downloaded`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errorMessage = msg;
      toast.error(msg);
    } finally {
      setupProgress = null;
      downloadTarget = null;
      settingUp = false;
    }
  }

  async function handleDeleteModel(modelId: WhisperModelId = selectedModelId) {
    if (!isDesktopRuntime || settingUp || deleting || activeJobId) return;
    deleting = true;
    errorMessage = null;
    try {
      const label = status?.models.find((m) => m.id === modelId)?.label ?? "Model";
      status = await desktopRpc.deleteWhisperModel({ modelId });
      deleteConfirmDialogOpen = false;
      toast.success(`${label} deleted`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errorMessage = msg;
      toast.error(msg);
    } finally {
      deleting = false;
    }
  }

  async function handleSetupAligner() {
    if (!isDesktopRuntime || settingUp || deleting) return;
    settingUp = true;
    downloadTarget = "aligner";
    errorMessage = null;
    try {
      status = await desktopRpc.ensureFuseAlignBinary();
      toast.success("FuseAlign v2 ready");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errorMessage = msg;
      toast.error(msg);
    } finally {
      setupProgress = null;
      downloadTarget = null;
      settingUp = false;
    }
  }

  async function handleDownloadAligner() {
    if (!isDesktopRuntime || settingUp || deleting) return;
    settingUp = true;
    downloadTarget = "aligner";
    errorMessage = null;
    try {
      status = await desktopRpc.downloadAlignerModel();
      toast.success("FuseAlign v2 model downloaded");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errorMessage = msg;
      toast.error(msg);
    } finally {
      setupProgress = null;
      downloadTarget = null;
      settingUp = false;
    }
  }

  async function handleDeleteAligner() {
    if (!isDesktopRuntime || settingUp || deleting || activeJobId) return;
    deleting = true;
    errorMessage = null;
    try {
      status = await desktopRpc.deleteAlignerModel();
      deleteAlignerDialogOpen = false;
      toast.success("FuseAlign v2 model deleted");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errorMessage = msg;
      toast.error(msg);
    } finally {
      deleting = false;
    }
  }

  function handleProbeResults(results: ProbeFileResult[], project?: PremiereProject): number {
    const valid: MediaInfo[] = [];
    const rejected: string[] = [];

    for (const entry of results) {
      if (entry.ok) {
        if (!entry.media.hasAudio) {
          rejected.push(`${entry.media.fileName} (no audio track)`);
        } else {
          valid.push(entry.media);
        }
      } else {
        rejected.push(`${entry.fileName} (${entry.message})`);
      }
    }

    const additions: QueueItem[] = [];
    if (valid.length > 0) {
      const existing = new Set(queue.map((q) => normalizePathKey(q.media.filePath)));
      for (const media of valid) {
        const key = normalizePathKey(media.filePath);
        if (existing.has(key)) continue;
        existing.add(key);
        additions.push({
          id: crypto.randomUUID(),
          premiereProject: project,
          media,
          status: "queued",
          progress: null,
          result: null,
          error: null,
        });
      }
      if (additions.length > 0) {
        queue = [...queue, ...additions];
        if (!outputDir) {
          outputDir = dirNameOf(additions[0]!.media.filePath) || null;
        }
      }
    }

    if (rejected.length > 0) {
      errorMessage = `Skipped: ${rejected.slice(0, 3).join(", ")}${rejected.length > 3 ? ` +${rejected.length - 3} more` : ""}`;
    }
    return additions.length;
  }

  export async function enqueuePaths(
    filePaths: string[],
    project?: PremiereProject,
  ): Promise<number> {
    if (!isDesktopRuntime || filePaths.length === 0) return 0;

    const transcriptPaths = project ? [] : filePaths.filter(isTranscriptPath);
    const mediaPaths = filePaths.filter((p) => !isTranscriptPath(p));

    if (transcriptPaths.length > 0 && mediaPaths.length === 0) {
      await openTranscriptFile(transcriptPaths[0]!);
      return 0;
    }

    if (!toolchainReady || probing || settingUp || deleting || activeJobId || isUpdating) {
      return 0;
    }

    errorMessage = null;
    probing = true;
    try {
      let count = 0;
      if (mediaPaths.length > 0) {
        const probed = await desktopRpc.probeMediaFiles({ filePaths: mediaPaths });
        count = handleProbeResults(probed, project);
      }
      if (transcriptPaths.length > 0) {
        await openTranscriptFile(transcriptPaths[0]!);
      }
      return count;
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
      return 0;
    } finally {
      probing = false;
    }
  }

  async function handlePickFiles() {
    if (
      !isDesktopRuntime ||
      !toolchainReady ||
      probing ||
      settingUp ||
      deleting ||
      activeJobId ||
      isUpdating
    ) {
      return;
    }
    errorMessage = null;
    probing = true;
    try {
      const picked = await desktopRpc.pickTranscribeFiles();
      if (picked.mediaResults.length > 0) {
        handleProbeResults(picked.mediaResults);
      }
      if (picked.transcriptPaths.length > 0) {
        await openTranscriptFile(picked.transcriptPaths[0]!);
      }
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      probing = false;
    }
  }

  async function handlePickOutputFolder() {
    if (!isDesktopRuntime || activeJobId) return;
    try {
      const folder = await desktopRpc.pickOutputFolder({
        startingFolder: outputDir ?? undefined,
      });
      if (folder) outputDir = folder;
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  function toggleFormat(fmt: TranscriptOutputFormat) {
    if (outputFormats.includes(fmt)) {
      if (outputFormats.length === 1) return;
      outputFormats = outputFormats.filter((f) => f !== fmt);
    } else {
      outputFormats = [...outputFormats, fmt];
    }
  }

  function removeItem(id: string) {
    if (activeJobId) return;
    queue = queue.filter((q) => q.id !== id);
    if (activeViewerItemId === id) {
      activeViewerItemId = null;
      transcriptDialogOpen = false;
    }
  }

  function handleReset() {
    if (activeJobId) return;
    queue = [];
    activeViewerItemId = null;
    transcriptDialogOpen = false;
    errorMessage = null;
    searchQuery = "";
  }

  async function handleStart() {
    if (
      !isDesktopRuntime ||
      queue.length === 0 ||
      probing ||
      activeJobId ||
      !toolReady ||
      isUpdating
    )
      return;
    errorMessage = null;

    // Only an explicit repeat should process and send finished items again.
    if (repeatBatch) {
      queue = queue.map((item) => ({
        ...item,
        status: "queued",
        progress: null,
        result: null,
        error: null,
      }));
    }
    const pending = queue.filter((item) => item.status === "queued");

    try {
      const { jobId } = await desktopRpc.startBatchTranscribe({
        items: pending.map((item) => ({
          id: item.id,
          inputPath: item.media.filePath,
          outputDir: outputDir ?? dirNameOf(item.media.filePath),
          modelId: selectedModelId,
          language: selectedModel?.forcedLanguage ?? language,
          formats: [...outputFormats],
          translateToEnglish:
            selectedModel?.supportsTranslation === false ? false : translateToEnglish,
          device: selectedDevice,
          captionMode,
          tightWordSync,
          gapless,
        })),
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
      await desktopRpc.cancelTranscribe({ jobId });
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

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      copiedHint = label;
      setTimeout(() => {
        if (copiedHint === label) copiedHint = null;
      }, 1500);
    } catch {
      errorMessage = "Clipboard write failed.";
    }
  }

  function updateItem(id: string, patch: Partial<QueueItem>) {
    queue = queue.map((item) => (item.id === id ? { ...item, ...patch } : item));
  }

  onMount(() => {
    void refreshStatus();
    const unsubs = [
      onRpcMessage("whisperSetupProgress", (p) => {
        setupProgress = p.stage === "ready" || !settingUp ? null : p;
      }),
      onRpcMessage("transcribeItemStart", ({ jobId, itemId }) => {
        if (jobId === activeJobId) {
          updateItem(itemId, { status: "running", progress: null, error: null });
        }
      }),
      onRpcMessage("transcribeItemProgress", ({ jobId, itemId, ...progress }) => {
        if (jobId === activeJobId) {
          updateItem(itemId, { status: "running", progress });
        }
      }),
      onRpcMessage("transcribeItemComplete", ({ jobId, itemId, ...res }) => {
        if (jobId === activeJobId) {
          const item = queue.find((q) => q.id === itemId);
          if (!item || item.status === "completed") return;
          updateItem(itemId, { status: "completed", progress: null, result: res });
          void autoSendToPremiere(res, item.premiereProject);
        }
      }),
      onRpcMessage("transcribeItemError", ({ jobId, itemId, message }) => {
        if (jobId === activeJobId) {
          updateItem(itemId, { status: "failed", progress: null, error: message });
        }
      }),
      onRpcMessage("transcribeBatchComplete", ({ jobId, ...res }) => {
        if (jobId === activeJobId) {
          activeJobId = null;
          cancelling = false;
          if (res.failedCount === 0) {
            toast.success(
              res.completedCount === 1
                ? "Transcription complete"
                : `Transcribed ${res.completedCount} files`,
            );
          } else if (res.completedCount === 0) {
            toast.error(
              res.failedCount === 1
                ? "Transcription failed"
                : `${res.failedCount} transcriptions failed`,
            );
          } else {
            toast.warning(`Transcribed ${res.completedCount}, ${res.failedCount} failed`);
          }
        }
      }),
      onRpcMessage("transcribeBatchCancelled", ({ jobId }) => {
        if (jobId === activeJobId) {
          activeJobId = null;
          cancelling = false;
          queue = queue.map((item) =>
            item.status === "queued" || item.status === "running"
              ? { ...item, status: "cancelled", progress: null }
              : item,
          );
          toast.info("Transcription cancelled");
        }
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
        <h1 class="text-base font-semibold tracking-tight">Transcribe</h1>
        <span
          class="border-border bg-secondary text-secondary-foreground rounded-md border px-1.5 py-0.5 text-[11px] font-medium"
        >
          whisper.cpp · {selectedDeviceOption?.shortLabel ?? "CPU"}
        </span>
      </div>
      <p class="text-muted-foreground text-xs">
        Audio-only transcription for videos and audio files. Never reads video frames or subtitles.
      </p>
    </div>
  </header>

  {#if isDesktopRuntime && toolchain && !toolchain.ready}
    <div
      class="border-border bg-card/50 flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed px-6 py-10 text-center"
    >
      <p class="text-sm font-medium">FFmpeg setup required</p>
      <p class="text-muted-foreground max-w-sm text-xs">
        FFmpeg extracts the audio track before transcription runs.
      </p>
      <Button disabled={isUpdating} onclick={onInstallToolchain}>
        <HugeiconsIcon icon={Download01Icon} size={14} />
        Setup FFmpeg
      </Button>
    </div>
  {:else if isDesktopRuntime && status && !binaryReady}
    <div class="border-border bg-card flex flex-col gap-3 rounded-xl border p-4">
      <div class="flex items-center justify-between gap-4">
        <div class="min-w-0 flex-1 space-y-0.5">
          <h2 class="text-foreground text-sm font-medium">whisper.cpp</h2>
          <p class="text-muted-foreground text-xs">
            One-time download to run transcription locally.
          </p>
        </div>
        {#if status.autoInstallSupported}
          <Button size="sm" class="shrink-0" disabled={settingUp} onclick={handleSetupBinary}>
            <HugeiconsIcon icon={Download01Icon} size={14} />
            {settingUp ? "Installing..." : "Install"}
          </Button>
        {/if}
      </div>

      {#if settingUp && downloadTarget === "binary" && setupProgress}
        <div class="space-y-1.5">
          <div class="flex items-center justify-between gap-2 text-xs">
            <span class="text-muted-foreground truncate">{setupProgress.message}</span>
            {#if setupProgress.percent !== undefined}
              <span class="text-foreground shrink-0 font-medium tabular-nums">
                {setupProgress.percent}%
              </span>
            {/if}
          </div>
          <div class="bg-secondary h-1.5 w-full overflow-hidden rounded-full">
            {#if setupProgress.percent !== undefined}
              <div
                class="bg-primary h-full transition-all duration-150"
                style:width={`${setupProgress.percent}%`}
              ></div>
            {:else}
              <div class="bg-primary h-full w-1/3 animate-pulse rounded-full"></div>
            {/if}
          </div>
        </div>
      {/if}

      {#if status.error}
        <p class="text-destructive text-xs break-words">{status.error}</p>
      {/if}
    </div>
  {:else if isDesktopRuntime && status}
    <div class="border-border bg-card flex flex-col gap-2 rounded-xl border px-2.5 py-2">
      <div class="flex items-center gap-2">
        <span class="text-muted-foreground w-12 shrink-0 text-xs font-medium">Model</span>
        <div class="min-w-0 flex-1">
          <Select.Root
            type="single"
            bind:value={selectedModelId}
            disabled={settingUp || Boolean(activeJobId)}
          >
            <Select.Trigger class="w-full text-xs">
              {selectedModel ? selectedModel.label : "Select model"}
            </Select.Trigger>
            <Select.Content>
              {#each status.models as model (model.id)}
                <Select.Item value={model.id} label={model.label} class="text-xs" />
              {/each}
            </Select.Content>
          </Select.Root>
        </div>
        {#if selectedModel}
          <div class="flex shrink-0 items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon-sm"
              class="text-muted-foreground hover:text-foreground shrink-0"
              aria-label="Model info and supported languages"
              title="Model info & supported languages"
              onclick={() => {
                languageSearchQuery = "";
                modelInfoDialogOpen = true;
              }}
            >
              <HugeiconsIcon icon={InformationCircleIcon} size={15} />
            </Button>
            {#if selectedModel.installed}
              <Button
                variant="ghost"
                size="icon-sm"
                class="text-muted-foreground hover:text-destructive shrink-0"
                aria-label="Delete model"
                title="Delete model"
                disabled={settingUp || deleting || Boolean(activeJobId)}
                onclick={() => (deleteConfirmDialogOpen = true)}
              >
                <HugeiconsIcon icon={Delete02Icon} size={15} />
              </Button>
            {:else}
              <Button
                size="icon-sm"
                class="shrink-0"
                aria-label={downloadTarget === "model" ? "Downloading model" : "Download model"}
                title={downloadTarget === "model"
                  ? "Downloading..."
                  : `Download (${formatBytes(selectedModel.sizeBytes)})`}
                disabled={settingUp || deleting || Boolean(activeJobId)}
                onclick={() => handleDownloadModel(selectedModelId)}
              >
                <HugeiconsIcon icon={Download01Icon} size={15} />
              </Button>
            {/if}
          </div>
        {/if}
      </div>

      {#if deviceOptions.length > 0}
        <div class="flex items-center gap-2">
          <span class="text-muted-foreground w-12 shrink-0 text-xs font-medium">Device</span>
          <div class="min-w-0 flex-1">
            <Select.Root
              type="single"
              bind:value={selectedDevice}
              disabled={settingUp || Boolean(activeJobId)}
            >
              <Select.Trigger class="w-full text-xs">
                {selectedDeviceOption?.label ?? "Auto"}
              </Select.Trigger>
              <Select.Content>
                {#each deviceOptions as opt (opt.id)}
                  <Select.Item
                    value={opt.id}
                    disabled={!opt.available}
                    label={opt.available || !opt.reason
                      ? opt.label
                      : `${opt.label} · ${opt.reason}`}
                    class="text-xs"
                  />
                {/each}
              </Select.Content>
            </Select.Root>
          </div>
        </div>
      {/if}

      {#if settingUp && downloadTarget === "model" && setupProgress}
        <div class="flex flex-col gap-1.5 pt-0.5">
          <div class="flex items-center justify-between text-xs">
            <span class="truncate font-medium">{setupProgress.message}</span>
            {#if setupProgress.percent !== undefined}
              <span class="text-muted-foreground tabular-nums">{setupProgress.percent}%</span>
            {/if}
          </div>
          {#if setupProgress.percent !== undefined}
            <div class="bg-secondary h-1.5 w-full overflow-hidden rounded-full">
              <div
                class="bg-primary h-full transition-all duration-150"
                style:width={`${setupProgress.percent}%`}
              ></div>
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {/if}

  {#if queue.length === 0}
    <button
      type="button"
      class="group border-border bg-card/50 hover:border-foreground/30 hover:bg-card disabled:hover:border-border disabled:hover:bg-card/50 flex cursor-pointer flex-col items-center justify-center gap-3 rounded-lg border border-dashed px-6 py-12 text-center transition-colors disabled:cursor-not-allowed disabled:opacity-50"
      disabled={probing || !toolchainReady || settingUp || deleting || isUpdating}
      onclick={handlePickFiles}
    >
      <div
        class="border-border bg-background text-muted-foreground group-hover:text-foreground group-disabled:text-muted-foreground flex size-11 items-center justify-center rounded-full border transition-colors"
      >
        <HugeiconsIcon icon={Mic01Icon} size={20} />
      </div>
      <div class="space-y-1">
        <p class="text-sm font-medium">
          {probing ? "Inspecting media..." : "Select audio or video files"}
        </p>
        <p class="text-muted-foreground text-xs">
          Exports .srt, .vtt, .txt, or .json — or pick an existing transcript to view
        </p>
      </div>
    </button>
  {:else}
    <section class="flex flex-col gap-2">
      {#each queue as item (item.id)}
        {const isAudio = $derived(item.media.mediaKind === "audio")}
        {const desc = $derived(
          item.status === "completed" && item.result
            ? `${item.result.segments.length} segments · ${item.result.language}${item.result.executionProvider ? ` · ${item.result.executionProvider.toUpperCase()}` : ""} · ${(item.result.durationMs / 1000).toFixed(1)}s`
            : item.status === "running" && item.progress
              ? item.progress.message
              : `${isAudio ? "Audio" : "Video (audio only)"} · ${formatDuration(item.media.durationSeconds)}`,
        )}
        {#snippet itemFooter()}
          <div class="flex w-full flex-col gap-2">
            {#if item.status === "running" && item.progress}
              <div class="bg-secondary h-1.5 w-full overflow-hidden rounded-full">
                <div
                  class="bg-primary h-full transition-all duration-150"
                  style:width={`${item.progress.percent}%`}
                ></div>
              </div>
            {/if}
            {#if item.error}
              <p
                class="border-destructive/40 bg-destructive/10 text-destructive rounded-md border px-2.5 py-1.5 text-xs"
              >
                {item.error}
              </p>
            {/if}
            {#if item.result}
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-1.5">
                  {#each Object.entries(item.result.outputPaths) as [fmt, filePath]}
                    {#if filePath}
                      <Button
                        variant="outline"
                        size="sm"
                        onclick={() => void desktopRpc.revealFile({ filePath })}
                      >
                        <HugeiconsIcon icon={Folder01Icon} size={12} />
                        .{fmt}
                      </Button>
                    {/if}
                  {/each}
                </div>
                <div class="flex flex-wrap items-center gap-1.5">
                  <PremiereButton result={item.result} />
                  <Button variant="secondary" size="sm" onclick={() => openTranscript(item.id)}>
                    View transcript
                  </Button>
                </div>
              </div>
            {/if}
          </div>
        {/snippet}

        <Attachment
          title={item.media.fileName}
          icon={isAudio ? FileAudioIcon : Video01Icon}
          badge={isAudio ? "Audio" : "Video → Audio"}
          description={item.premiereProject
            ? `${desc} · Premiere Pro · ${item.premiereProject.name}`
            : desc}
          footer={item.status === "running" || item.error || item.result ? itemFooter : undefined}
        >
          {#snippet actions()}
            {#if item.status === "completed"}
              <HugeiconsIcon icon={CheckmarkCircle02Icon} size={15} class="text-emerald-500" />
            {:else if !activeJobId}
              <Button
                variant="ghost"
                class="text-muted-foreground hover:text-foreground h-max w-max p-1"
                aria-label="Remove"
                onclick={() => removeItem(item.id)}
              >
                <HugeiconsIcon icon={Cancel01Icon} size={14} />
              </Button>
            {/if}
          {/snippet}
        </Attachment>
      {/each}

      {#if !activeJobId}
        <div class="flex justify-end">
          <Button
            variant="ghost"
            class="text-muted-foreground hover:text-foreground mr-1 h-auto items-end gap-1 p-0 text-xs leading-none hover:bg-transparent dark:hover:bg-transparent"
            disabled={probing || settingUp || deleting || isUpdating}
            onclick={handlePickFiles}
          >
            <HugeiconsIcon icon={Add01Icon} size={10} class="size-2.5" />
            add
          </Button>
        </div>
      {/if}
    </section>

    <section class="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div class="flex flex-col gap-1.5">
        <span class="text-muted-foreground text-xs font-medium">Language</span>
        {#if selectedModel?.languages === "hinglish"}
          <Select.Root type="single" value="hinglish" disabled>
            <Select.Trigger class="w-full text-xs">Hinglish (Roman script)</Select.Trigger>
            <Select.Content>
              <Select.Item value="hinglish" label="Hinglish (Roman script)" class="text-xs" />
            </Select.Content>
          </Select.Root>
        {:else}
          <Select.Root type="single" bind:value={language} disabled={Boolean(activeJobId)}>
            <Select.Trigger class="w-full text-xs">
              {LANGUAGE_OPTIONS.find((l) => l.value === language)?.label ?? "Auto-detect"}
            </Select.Trigger>
            <Select.Content>
              {#each LANGUAGE_OPTIONS as opt (opt.value)}
                <Select.Item value={opt.value} label={opt.label} class="text-xs" />
              {/each}
            </Select.Content>
          </Select.Root>
        {/if}
      </div>

      <div class="flex flex-col gap-1.5">
        <span class="text-muted-foreground text-xs font-medium">Caption Mode</span>
        <Select.Root type="single" bind:value={captionMode} disabled={Boolean(activeJobId)}>
          <Select.Trigger class="w-full text-xs">
            {CAPTION_MODE_OPTIONS.find((m) => m.value === captionMode)?.label ?? "Standard"}
          </Select.Trigger>
          <Select.Content>
            {#each CAPTION_MODE_OPTIONS as opt (opt.value)}
              <Select.Item value={opt.value} label={opt.label} class="text-xs" />
            {/each}
          </Select.Content>
        </Select.Root>
      </div>

      <div class="flex flex-col gap-1.5 sm:col-span-2">
        <span class="text-muted-foreground text-xs font-medium">Output Formats</span>
        <div class="flex flex-wrap items-center gap-2">
          {#each ALL_FORMATS as fmt (fmt)}
            {const active = $derived(outputFormats.includes(fmt))}
            <button
              type="button"
              disabled={Boolean(activeJobId)}
              class="cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium uppercase transition-colors disabled:opacity-50 {active
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border bg-card text-muted-foreground hover:text-foreground'}"
              onclick={() => toggleFormat(fmt)}
            >
              .{fmt}
            </button>
          {/each}
          <div class="ml-auto flex flex-wrap items-center gap-3">
            <label
              class="text-muted-foreground flex cursor-pointer items-center gap-1.5 text-xs"
              title="Aligns every word precisely to the speech across English, Hindi, Hinglish, and other languages"
            >
              <Checkbox bind:checked={tightWordSync} disabled={Boolean(activeJobId) || settingUp} />
              Precise sync
            </label>
            <label
              class="text-muted-foreground flex cursor-pointer items-center gap-1.5 text-xs"
              title="Extends each word or line's end time to match the start of the next cue so there are no gaps on your editing timeline"
            >
              <Checkbox bind:checked={gapless} disabled={Boolean(activeJobId)} />
              No gaps
            </label>
            {#if selectedModel?.supportsTranslation !== false}
              <label class="text-muted-foreground flex cursor-pointer items-center gap-1.5 text-xs">
                <Checkbox bind:checked={translateToEnglish} disabled={Boolean(activeJobId)} />
                Translate to English
              </label>
            {/if}
          </div>
        </div>
        {#if tightWordSync && aligner}
          <div
            class="border-border bg-card flex flex-col gap-1.5 rounded-xl border py-1.5 pr-1.5 pl-2.5 text-xs"
          >
            <div class="flex min-h-7 items-center justify-between gap-2">
              <div class="min-w-0 flex-1">
                <p class="text-foreground truncate font-medium">
                  {aligner.label} ({formatBytes(aligner.sizeBytes)})
                </p>
                <p class="text-muted-foreground text-[11px] leading-snug">
                  Required for precise sync.
                </p>
              </div>
              {#if aligner.binaryReady === false}
                <Button
                  size="icon-sm"
                  class="shrink-0"
                  aria-label={downloadTarget === "aligner"
                    ? "Installing FuseAlign CLI"
                    : "Build FuseAlign CLI"}
                  title={downloadTarget === "aligner"
                    ? "Installing..."
                    : aligner.buildToolsAvailable
                      ? "Build FuseAlign CLI"
                      : "Requires git, cmake, and a C++ compiler"}
                  disabled={!aligner.buildToolsAvailable ||
                    settingUp ||
                    deleting ||
                    Boolean(activeJobId)}
                  onclick={handleSetupAligner}
                >
                  <HugeiconsIcon icon={Download01Icon} size={15} />
                </Button>
              {:else if aligner.installed}
                <Button
                  variant="ghost"
                  size="icon-sm"
                  class="text-muted-foreground hover:text-destructive shrink-0"
                  aria-label="Delete aligner model"
                  title="Delete aligner model"
                  disabled={settingUp || deleting || Boolean(activeJobId)}
                  onclick={() => (deleteAlignerDialogOpen = true)}
                >
                  <HugeiconsIcon icon={Delete02Icon} size={15} />
                </Button>
              {:else}
                <Button
                  size="icon-sm"
                  class="shrink-0"
                  aria-label={downloadTarget === "aligner"
                    ? "Downloading aligner model"
                    : "Download aligner model"}
                  title={downloadTarget === "aligner"
                    ? "Downloading..."
                    : `Download (${formatBytes(aligner.sizeBytes)})`}
                  disabled={settingUp || deleting || Boolean(activeJobId)}
                  onclick={handleDownloadAligner}
                >
                  <HugeiconsIcon icon={Download01Icon} size={15} />
                </Button>
              {/if}
            </div>
            {#if settingUp && downloadTarget === "aligner" && setupProgress}
              <div class="flex flex-col gap-1.5 pr-1.5 pb-1">
                <div class="flex items-center justify-between text-xs">
                  <span class="truncate font-medium">{setupProgress.message}</span>
                  {#if setupProgress.percent !== undefined}
                    <span class="text-muted-foreground tabular-nums">{setupProgress.percent}%</span>
                  {/if}
                </div>
                {#if setupProgress.percent !== undefined}
                  <div class="bg-secondary h-1.5 w-full overflow-hidden rounded-full">
                    <div
                      class="bg-primary h-full transition-all duration-150"
                      style:width={`${setupProgress.percent}%`}
                    ></div>
                  </div>
                {/if}
              </div>
            {/if}
          </div>
        {/if}
      </div>

      <div class="flex flex-col gap-1.5 sm:col-span-2">
        <span class="text-muted-foreground text-xs font-medium">Output Folder</span>
        <div class="flex items-center gap-2">
          <Input
            bind:value={() => outputDir ?? "", (v) => (outputDir = v.trim() || null)}
            disabled={Boolean(activeJobId)}
            placeholder="Same folder as source file"
            class="h-8 font-mono text-xs md:text-xs"
          />
          <Button
            variant="outline"
            size="icon"
            aria-label="Choose output folder"
            disabled={Boolean(activeJobId)}
            onclick={handlePickOutputFolder}
          >
            <HugeiconsIcon icon={Folder01Icon} size={14} />
          </Button>
        </div>
      </div>
    </section>

    <div class="flex items-center justify-end gap-2">
      {#if activeJobId}
        <Button variant="destructive" size="sm" disabled={cancelling} onclick={handleCancel}>
          <HugeiconsIcon icon={Cancel01Icon} size={14} />
          {cancelling ? "Cancelling..." : "Cancel"}
        </Button>
      {:else}
        <Button variant="ghost" size="icon" aria-label="Clear" onclick={handleReset}>
          <HugeiconsIcon icon={Cancel01Icon} size={14} />
        </Button>
        <Button
          class="px-3.5"
          disabled={!toolReady || probing || settingUp || isUpdating}
          onclick={handleStart}
        >
          {repeatBatch ? "Transcribe again" : "Transcribe"}
        </Button>
      {/if}
    </div>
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
        onclick={() => (errorMessage = null)}
      >
        <HugeiconsIcon icon={Cancel01Icon} size={14} />
      </button>
    </div>
  {/if}
</div>

<Dialog.Root bind:open={transcriptDialogOpen}>
  <Dialog.Content class="flex h-[75vh] w-[calc(100%-2rem)] max-w-2xl flex-col gap-0 p-0">
    {#if activeTranscript}
      <Dialog.Header class="border-border gap-3 border-b p-4">
        <div class="min-w-0 pr-8">
          <Dialog.Title class="truncate">{activeTranscript.title}</Dialog.Title>
          <Dialog.Description>
            {activeTranscript.segments.length}
            {activeTranscript.captionMode === "word" ? "words" : "segments"} · {activeTranscript.language}{#if activeTranscript.captionMode && activeTranscript.captionMode !== "standard"}
              · {CAPTION_MODE_OPTIONS.find((m) => m.value === activeTranscript.captionMode)
                ?.label ?? activeTranscript.captionMode}{/if}
          </Dialog.Description>
        </div>
        <div class="flex items-center gap-2">
          <div class="relative min-w-0 flex-1">
            <HugeiconsIcon
              icon={Search01Icon}
              size={12}
              class="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2"
            />
            <Input
              bind:value={searchQuery}
              placeholder="Search transcript..."
              class="h-8 pl-7.5 text-xs md:text-xs"
            />
          </div>
          <Button
            variant="outline"
            size="sm"
            class="shrink-0"
            onclick={() => copyText(activeTranscript.text, "Copied text")}
          >
            <HugeiconsIcon icon={Copy01Icon} size={12} />
            {copiedHint === "Copied text" ? "Copied" : "Copy text"}
          </Button>
        </div>
      </Dialog.Header>

      <ScrollArea class="min-h-0 flex-1" viewportClass="px-2 py-2">
        {#if filteredSegments.length === 0}
          <p class="text-muted-foreground py-10 text-center text-xs">No matching segments.</p>
        {:else}
          <div class="divide-border/50 flex flex-col divide-y">
            {#each filteredSegments as seg, idx (idx)}
              <button
                type="button"
                class="hover:bg-accent/50 flex cursor-pointer items-start gap-3 rounded-md px-2.5 py-2 text-left transition-colors"
                onclick={() => copyText(seg.text, `seg-${idx}`)}
                title="Click to copy line"
              >
                <span
                  class="text-muted-foreground min-w-18 shrink-0 font-mono text-[11px] tabular-nums"
                >
                  {formatTimestampMs(seg.startMs)}
                </span>
                <span class="text-foreground min-w-0 flex-1 text-xs leading-relaxed">
                  {seg.text}
                </span>
                {#if copiedHint === `seg-${idx}`}
                  <span class="text-muted-foreground shrink-0 text-[10px]">Copied</span>
                {/if}
              </button>
            {/each}
          </div>
        {/if}
      </ScrollArea>

      <Dialog.Footer
        class="border-border flex-row flex-wrap items-center justify-start gap-1.5 border-t px-4 py-3 sm:justify-start"
      >
        {#each Object.entries(activeTranscript.outputPaths) as [fmt, filePath]}
          {#if filePath}
            <Button
              variant="outline"
              size="sm"
              onclick={() => void desktopRpc.revealFile({ filePath })}
            >
              <HugeiconsIcon icon={Folder01Icon} size={12} />
              .{fmt}
            </Button>
          {/if}
        {/each}
        {#if viewedItem?.result || (standaloneTranscript?.format !== "txt" && activeTranscript.segments.length > 0)}
          <PremiereButton result={activeTranscript} />
        {/if}
      </Dialog.Footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={modelInfoDialogOpen}>
  <Dialog.Content class="flex h-[75vh] w-[calc(100%-2rem)] max-w-lg flex-col gap-0 p-0">
    {#if selectedModel}
      <Dialog.Header class="border-border gap-1.5 border-b p-4 pr-12">
        <Dialog.Title class="truncate">{selectedModel.label}</Dialog.Title>
        <Dialog.Description>{selectedModel.description}</Dialog.Description>
      </Dialog.Header>

      <div class="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden p-4">
        <div
          class="border-border/70 bg-background/60 grid grid-cols-2 gap-x-4 gap-y-3 rounded-lg border p-3"
        >
          <div class="min-w-0">
            <span
              class="text-muted-foreground block text-[10px] font-medium tracking-wider uppercase"
            >
              Languages
            </span>
            <span class="text-foreground block text-xs font-medium">
              {selectedModel.languagesLabel ??
                `${selectedModel.supportedLanguages?.length ?? 0} languages`}
            </span>
          </div>
          <div class="min-w-0">
            <span
              class="text-muted-foreground block text-[10px] font-medium tracking-wider uppercase"
            >
              Translation
            </span>
            <span class="text-foreground block text-xs font-medium">
              {selectedModel.supportsTranslation ? "Supported (to EN)" : "Not supported"}
            </span>
          </div>
          <div class="min-w-0">
            <span
              class="text-muted-foreground block text-[10px] font-medium tracking-wider uppercase"
            >
              Accuracy
            </span>
            <span class="text-foreground block truncate text-xs font-medium">
              {selectedModel.accuracy ?? "—"}
            </span>
          </div>
          <div class="min-w-0">
            <span
              class="text-muted-foreground block text-[10px] font-medium tracking-wider uppercase"
            >
              Speed
            </span>
            <span class="text-foreground block truncate text-xs font-medium">
              {selectedModel.speed ?? "—"}
            </span>
          </div>
          <div class="min-w-0">
            <span
              class="text-muted-foreground block text-[10px] font-medium tracking-wider uppercase"
            >
              File
            </span>
            <span
              class="text-foreground block truncate font-mono text-[11px]"
              title={selectedModel.fileName}
            >
              {selectedModel.fileName}
            </span>
          </div>
          <div class="min-w-0">
            <span
              class="text-muted-foreground block text-[10px] font-medium tracking-wider uppercase"
            >
              Size
            </span>
            <span class="text-foreground block text-xs font-medium tabular-nums">
              {formatBytes(selectedModel.sizeBytes)}
            </span>
          </div>
        </div>

        {#if selectedModel.supportedLanguages && selectedModel.supportedLanguages.length > 0}
          <div class="flex min-h-0 flex-1 flex-col gap-2.5">
            <div class="relative">
              <HugeiconsIcon
                icon={Search01Icon}
                size={12}
                class="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2"
              />
              <Input
                bind:value={languageSearchQuery}
                placeholder="Search by language or code..."
                class="h-8 pl-7.5 text-xs md:text-xs"
              />
            </div>
            <ScrollArea
              class="border-border/70 bg-background/40 min-h-0 flex-1 rounded-lg border"
              viewportClass="p-2"
            >
              {#if filteredLanguages.length === 0}
                <p class="text-muted-foreground py-8 text-center text-xs">No matching languages.</p>
              {:else}
                <div class="grid grid-cols-2 gap-1">
                  {#each filteredLanguages as lang (lang.code)}
                    <div
                      class="hover:bg-accent/50 flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-xs"
                    >
                      <span class="text-foreground truncate">{lang.name}</span>
                      <span class="text-muted-foreground shrink-0 font-mono text-[10px] uppercase">
                        {lang.code}
                      </span>
                    </div>
                  {/each}
                </div>
              {/if}
            </ScrollArea>
          </div>
        {:else}
          <p class="text-muted-foreground text-xs">
            Restart PostKit to load the full supported language list for this model.
          </p>
        {/if}
      </div>

      {#if !selectedModel.installed}
        <Dialog.Footer class="border-border border-t px-4 py-3">
          <Button
            class="w-full"
            disabled={settingUp || Boolean(activeJobId)}
            onclick={() => handleDownloadModel(selectedModelId)}
          >
            <HugeiconsIcon icon={Download01Icon} size={14} />
            {settingUp ? "Downloading..." : `Download (${formatBytes(selectedModel.sizeBytes)})`}
          </Button>
        </Dialog.Footer>
      {/if}
    {/if}
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={deleteConfirmDialogOpen}>
  <Dialog.Content class="w-[calc(100%-2rem)] max-w-sm">
    {#if selectedModel}
      <Dialog.Header>
        <Dialog.Title>Delete model?</Dialog.Title>
        <Dialog.Description>
          Remove <span class="text-foreground font-medium">{selectedModel.label}</span>
          ({formatBytes(selectedModel.sizeBytes)}) from disk. You can re-download it anytime.
        </Dialog.Description>
      </Dialog.Header>
      <Dialog.Footer>
        <Button
          variant="outline"
          disabled={deleting}
          onclick={() => (deleteConfirmDialogOpen = false)}
        >
          Cancel
        </Button>
        <Button
          variant="destructive"
          disabled={deleting}
          onclick={() => handleDeleteModel(selectedModel.id)}
        >
          {deleting ? "Deleting..." : "Delete"}
        </Button>
      </Dialog.Footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={deleteAlignerDialogOpen}>
  <Dialog.Content class="w-[calc(100%-2rem)] max-w-sm">
    {#if aligner}
      <Dialog.Header>
        <Dialog.Title>Delete aligner model?</Dialog.Title>
        <Dialog.Description>
          Remove
          <span class="text-foreground font-medium">{aligner.label}</span>
          ({formatBytes(aligner.sizeBytes)}) from disk. You can re-download it anytime.
        </Dialog.Description>
      </Dialog.Header>
      <Dialog.Footer>
        <Button
          variant="outline"
          disabled={deleting}
          onclick={() => (deleteAlignerDialogOpen = false)}
        >
          Cancel
        </Button>
        <Button variant="destructive" disabled={deleting} onclick={handleDeleteAligner}>
          {deleting ? "Deleting..." : "Delete"}
        </Button>
      </Dialog.Footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>
