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
    Search01Icon,
    SpeachToTextIcon,
    Video01Icon,
  } from "@hugeicons/core-free-icons";
  import { HugeiconsIcon } from "@hugeicons/svelte";
  import { DOWNLOAD_CANCELLED_MESSAGE } from "@postkit/media/rpc";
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

  import Hint from "#lib/components/Hint.svelte";
  import ModelSelectItem from "#lib/components/ModelSelectItem.svelte";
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
    formatModelLabel,
    formatTimestampMs,
    normalizePathKey,
  } from "#lib/format.js";
  import { loadPreferences, savePreferences } from "#lib/preferences.js";
  import { autoSendToPremiere } from "#lib/premiere.svelte.js";
  import { desktopRpc, isDesktopRuntime, onRpcMessage } from "#lib/rpc.js";

  import { type BatchItem, createBatchQueue } from "./batch-queue.js";

  interface QueueItem extends BatchItem<TranscribeProgress, TranscribeResult> {
    media: MediaInfo;
  }

  interface Props {
    toolchain: ToolchainStatus | null;
    toolchainReady: boolean;
    isUpdating: boolean;
    onInstallToolchain: () => Promise<void>;
    onActiveJobChange: (running: boolean) => void;
    onBusyChange?: (busy: boolean) => void;
  }

  let {
    toolchain,
    toolchainReady,
    isUpdating,
    onInstallToolchain,
    onActiveJobChange,
    onBusyChange,
  }: Props = $props();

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
  let cancellingDownload = $state(false);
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
  let outputDirIsCustom = $state(
    typeof savedPrefs.outputDir === "string" && Boolean(savedPrefs.outputDir.trim()),
  );
  let showAlignerSetup = $state(false);

  const TRANSCRIPT_PAGE_SIZE = 250;
  let visibleSegmentLimit = $state(TRANSCRIPT_PAGE_SIZE);

  const batch = $state(createBatchQueue<QueueItem>(autoSendToPremiere));
  const queue = $derived(batch.items);
  let activeViewerItemId = $state<string | null>(null);
  let standaloneTranscript = $state<ParsedTranscriptFile | null>(null);
  let transcriptDialogOpen = $state(false);
  let searchQuery = $state("");
  let copiedHint = $state<string | null>(null);

  let probing = $state(false);
  let errorMessage = $state<string | null>(null);

  $effect(() => {
    onActiveJobChange(batch.busy);
  });

  $effect(() => {
    onBusyChange?.(settingUp || deleting);
  });

  $effect(() => {
    if (selectedModel && !selectedModel.supportsTranslation && translateToEnglish) {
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
      outputDir: outputDirIsCustom ? outputDir : null,
    });
  });

  $effect(() => {
    void searchQuery;
    visibleSegmentLimit = TRANSCRIPT_PAGE_SIZE;
  });

  const deviceOptions = $derived(status?.devices ?? []);
  const selectedDeviceOption = $derived(
    deviceOptions.find((d) => d.id === selectedDevice) ?? deviceOptions[0] ?? null,
  );
  const selectedModel = $derived(
    status?.models.find((m) => m.id === selectedModelId) ?? status?.models[0] ?? null,
  );
  const aligner = $derived(status?.aligner ?? null);
  const showAlignerCard = $derived(
    Boolean(aligner) &&
      (showAlignerSetup ||
        (tightWordSync && (!aligner?.installed || aligner?.binaryReady === false))),
  );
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
    visibleSegmentLimit = TRANSCRIPT_PAGE_SIZE;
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
      visibleSegmentLimit = TRANSCRIPT_PAGE_SIZE;
      transcriptDialogOpen = true;
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  const languageOptions = $derived([
    { value: "auto", label: "Auto-detect" },
    ...(selectedModel?.supportedLanguages?.length
      ? selectedModel.supportedLanguages.map((l) => ({ value: l.code, label: l.name }))
      : LANGUAGE_OPTIONS.slice(1)),
  ]);

  const indexedSegments = $derived.by(() =>
    (activeTranscript?.segments ?? []).map((seg, index) => ({
      seg,
      key: `${seg.startMs}-${seg.endMs}-${index}`,
      lower: seg.text.toLowerCase(),
    })),
  );

  const filteredSegments = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return indexedSegments;
    return indexedSegments.filter((entry) => entry.lower.includes(q));
  });

  const visibleSegments = $derived(filteredSegments.slice(0, visibleSegmentLimit));

  export function openAlignerSetup() {
    showAlignerSetup = true;
    void refreshStatus();
  }

  export function modelStatus() {
    return status;
  }

  export async function refreshStatus() {
    if (!isDesktopRuntime) return;
    try {
      const next = await desktopRpc.getTranscribeStatus();
      status = next;
      if (!next.models.some((m) => m.id === selectedModelId) && next.models[0]) {
        selectedModelId = next.models[0].id;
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

  async function handleDownloadModel(modelId: WhisperModelId = selectedModelId) {
    if (!isDesktopRuntime || settingUp || deleting) return;
    settingUp = true;
    cancellingDownload = false;
    downloadTarget = "model";
    errorMessage = null;
    try {
      status = await desktopRpc.downloadWhisperModel({ modelId });
      const label = status.models.find((m) => m.id === modelId)?.label ?? "Model";
      toast.success(`${label} downloaded`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes(DOWNLOAD_CANCELLED_MESSAGE)) {
        toast.info(DOWNLOAD_CANCELLED_MESSAGE);
      } else {
        errorMessage = msg;
        toast.error(msg);
      }
      void refreshStatus();
    } finally {
      setupProgress = null;
      downloadTarget = null;
      cancellingDownload = false;
      settingUp = false;
    }
  }

  async function handleInstallRuntime() {
    if (!isDesktopRuntime || settingUp || deleting) return;
    settingUp = true;
    cancellingDownload = false;
    downloadTarget = "binary";
    errorMessage = null;
    try {
      status = await desktopRpc.ensureWhisperBinary();
      toast.success("whisper.cpp runtime installed");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes(DOWNLOAD_CANCELLED_MESSAGE)) {
        toast.info(DOWNLOAD_CANCELLED_MESSAGE);
      } else {
        errorMessage = msg;
        toast.error(msg);
      }
      void refreshStatus();
    } finally {
      setupProgress = null;
      downloadTarget = null;
      cancellingDownload = false;
      settingUp = false;
    }
  }

  async function handleCancelDownload(target: "whisper" | "aligner") {
    if (!isDesktopRuntime || !settingUp || cancellingDownload) return;
    cancellingDownload = true;
    try {
      await desktopRpc.cancelDownload({ target });
    } catch (err) {
      cancellingDownload = false;
      const msg = err instanceof Error ? err.message : String(err);
      errorMessage = msg;
      toast.error(msg);
    }
  }

  async function handleDeleteModel(modelId: WhisperModelId = selectedModelId) {
    if (!isDesktopRuntime || settingUp || deleting || batch.busy) return;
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
    if (!isDesktopRuntime || !aligner || settingUp || deleting) return;
    const build = aligner.binaryReady === false;
    settingUp = true;
    cancellingDownload = false;
    downloadTarget = "aligner";
    errorMessage = null;
    try {
      status = build
        ? await desktopRpc.ensureFuseAlignBinary()
        : await desktopRpc.downloadAlignerModel();
      toast.success(build ? "FuseAlign v2 ready" : "FuseAlign v2 model downloaded");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes(DOWNLOAD_CANCELLED_MESSAGE)) {
        toast.info(DOWNLOAD_CANCELLED_MESSAGE);
      } else {
        errorMessage = msg;
        toast.error(msg);
      }
      void refreshStatus();
    } finally {
      setupProgress = null;
      downloadTarget = null;
      cancellingDownload = false;
      settingUp = false;
    }
  }

  async function handleDeleteAligner() {
    if (!isDesktopRuntime || settingUp || deleting || batch.busy) return;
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
        batch.items = [...queue, ...additions];
        if (!outputDir) {
          outputDir = dirNameOf(additions[0]!.media.filePath) || null;
          outputDirIsCustom = false;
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

    if (!toolchainReady || probing || settingUp || deleting || batch.busy || isUpdating) {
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
      batch.busy ||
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
    if (!isDesktopRuntime || batch.busy) return;
    try {
      const folder = await desktopRpc.pickOutputFolder({
        startingFolder: outputDir ?? undefined,
      });
      if (folder) {
        outputDir = folder;
        outputDirIsCustom = true;
      }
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
    if (batch.busy) return;
    batch.items = queue.filter((q) => q.id !== id);
    if (queue.length === 0 && !outputDirIsCustom) outputDir = null;
    if (activeViewerItemId === id) {
      activeViewerItemId = null;
      transcriptDialogOpen = false;
    }
  }

  function handleReset() {
    if (batch.busy) return;
    batch.items = [];
    if (!outputDirIsCustom) outputDir = null;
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
      batch.busy ||
      !toolReady ||
      isUpdating
    )
      return;
    errorMessage = null;

    try {
      await batch.start((pending) =>
        desktopRpc.startBatchTranscribe({
          items: pending.map((item) => ({
            id: item.id,
            inputPath: item.media.filePath,
            outputDir: outputDir ?? dirNameOf(item.media.filePath),
            modelId: selectedModelId,
            language: selectedModel?.forcedLanguage ?? language,
            formats: [...outputFormats],
            translateToEnglish: Boolean(selectedModel?.supportsTranslation) && translateToEnglish,
            device: selectedDevice,
            captionMode,
            tightWordSync,
            gapless,
          })),
        }),
      );
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleCancel() {
    try {
      await batch.cancel(desktopRpc.cancelTranscribe);
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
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
      toast.error("Clipboard write failed.");
    }
  }

  onMount(() => {
    void refreshStatus();
    const unsubs = [
      onRpcMessage("whisperSetupProgress", (p) => {
        setupProgress = p.stage === "ready" || !settingUp ? null : p;
      }),
      onRpcMessage("transcribeItemStart", ({ jobId, itemId }) =>
        batch.progress(jobId, itemId, null),
      ),
      onRpcMessage("transcribeItemProgress", ({ jobId, itemId, ...progress }) =>
        batch.progress(jobId, itemId, progress),
      ),
      onRpcMessage("transcribeItemComplete", ({ jobId, itemId, ...result }) =>
        batch.complete(jobId, itemId, result),
      ),
      onRpcMessage("transcribeItemError", ({ jobId, itemId, message }) =>
        batch.fail(jobId, itemId, message),
      ),
      onRpcMessage("transcribeBatchComplete", ({ jobId, ...res }) => {
        if (batch.finish(jobId, res.results)) {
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
      onRpcMessage("batchStopped", ({ jobId, error }) => {
        if (!batch.stop(jobId, error)) return;
        if (error) toast.error(error);
        else toast.info("Transcription cancelled");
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
  {:else if isDesktopRuntime && status}
    <div class="border-border bg-card flex flex-col gap-2 rounded-xl border px-2.5 py-2">
      <div class="flex items-center gap-2">
        <span class="text-muted-foreground w-12 shrink-0 text-xs font-medium">Model</span>
        <div class="min-w-0 flex-1">
          <Select.Root
            type="single"
            bind:value={selectedModelId}
            disabled={settingUp || batch.busy}
          >
            <Select.Trigger class="w-full text-xs">
              {selectedModel
                ? formatModelLabel(selectedModel.label, selectedModel.sizeBytes)
                : "Select model"}
            </Select.Trigger>
            <Select.Content>
              {#each status.models as model (model.id)}
                <ModelSelectItem
                  value={model.id}
                  label={formatModelLabel(model.label, model.sizeBytes)}
                  title={model.label}
                  description={model.description}
                  fields={[
                    {
                      label: "Languages",
                      value:
                        model.languagesLabel ??
                        `${model.supportedLanguages?.length ?? 0} languages`,
                    },
                    {
                      label: "Translation",
                      value: model.supportsTranslation ? "Supported (to EN)" : "Not supported",
                    },
                    { label: "Accuracy", value: model.accuracy ?? "—" },
                    { label: "Speed", value: model.speed ?? "—" },
                    {
                      label: "Size",
                      value: formatBytes(model.sizeBytes),
                      tabular: true,
                      fullWidth: true,
                    },
                  ]}
                />
              {/each}
            </Select.Content>
          </Select.Root>
        </div>
        {#if selectedModel}
          <div class="flex shrink-0 items-center gap-0.5">
            {#if selectedModel.installed}
              {#if !binaryReady}
                {#if settingUp && downloadTarget === "binary"}
                  <Hint text={cancellingDownload ? "Cancelling..." : "Cancel download"}>
                    {#snippet children(props)}
                      <Button
                        {...props}
                        variant="outline"
                        size="icon-sm"
                        class="shrink-0"
                        aria-label="Cancel download"
                        disabled={cancellingDownload}
                        onclick={() => handleCancelDownload("whisper")}
                      >
                        <HugeiconsIcon icon={Cancel01Icon} size={15} />
                      </Button>
                    {/snippet}
                  </Hint>
                {:else}
                  <Hint text="Install whisper.cpp runtime">
                    {#snippet children(props)}
                      <Button
                        {...props}
                        size="icon-sm"
                        class="shrink-0"
                        aria-label="Install runtime"
                        disabled={settingUp || deleting || batch.busy}
                        onclick={handleInstallRuntime}
                      >
                        <HugeiconsIcon icon={Download01Icon} size={15} />
                      </Button>
                    {/snippet}
                  </Hint>
                {/if}
              {/if}
              <Hint text="Delete model">
                {#snippet children(props)}
                  <Button
                    {...props}
                    variant="ghost"
                    size="icon-sm"
                    class="text-muted-foreground hover:text-destructive shrink-0"
                    aria-label="Delete model"
                    disabled={settingUp || deleting || batch.busy}
                    onclick={() => (deleteConfirmDialogOpen = true)}
                  >
                    <HugeiconsIcon icon={Delete02Icon} size={15} />
                  </Button>
                {/snippet}
              </Hint>
            {:else if settingUp && downloadTarget === "model"}
              <Hint text={cancellingDownload ? "Cancelling..." : "Cancel download"}>
                {#snippet children(props)}
                  <Button
                    {...props}
                    variant="outline"
                    size="icon-sm"
                    class="shrink-0"
                    aria-label="Cancel download"
                    disabled={cancellingDownload}
                    onclick={() => handleCancelDownload("whisper")}
                  >
                    <HugeiconsIcon icon={Cancel01Icon} size={15} />
                  </Button>
                {/snippet}
              </Hint>
            {:else}
              <Hint text={`Download (${formatBytes(selectedModel.sizeBytes)})`}>
                {#snippet children(props)}
                  <Button
                    {...props}
                    size="icon-sm"
                    class="shrink-0"
                    aria-label="Download model"
                    disabled={settingUp || deleting || batch.busy}
                    onclick={() => handleDownloadModel(selectedModelId)}
                  >
                    <HugeiconsIcon icon={Download01Icon} size={15} />
                  </Button>
                {/snippet}
              </Hint>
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
              disabled={!binaryReady || settingUp || batch.busy}
            >
              <Select.Trigger class="w-full text-xs">
                {selectedModel?.installed && !binaryReady
                  ? "Runtime not installed"
                  : !binaryReady
                    ? "Model not downloaded"
                    : (selectedDeviceOption?.label ?? "Auto")}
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

      {#if settingUp && (downloadTarget === "model" || downloadTarget === "binary") && setupProgress}
        <div class="flex flex-col gap-1.5 pt-0.5">
          <div class="flex items-center justify-between text-xs">
            <span class="truncate font-medium">{setupProgress.message}</span>
            {#if setupProgress.percent !== undefined}
              <span class="text-muted-foreground tabular-nums">{setupProgress.percent}%</span>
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
        <HugeiconsIcon icon={SpeachToTextIcon} size={20} />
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
            {:else if !batch.busy}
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

      {#if !batch.busy}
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
          <Select.Root type="single" bind:value={language} disabled={batch.busy}>
            <Select.Trigger class="w-full text-xs">
              {languageOptions.find((l) => l.value === language)?.label ?? "Auto-detect"}
            </Select.Trigger>
            <Select.Content>
              {#each languageOptions as opt (opt.value)}
                <Select.Item value={opt.value} label={opt.label} class="text-xs" />
              {/each}
            </Select.Content>
          </Select.Root>
        {/if}
      </div>

      <div class="flex flex-col gap-1.5">
        <span class="text-muted-foreground text-xs font-medium">Caption Mode</span>
        <Select.Root type="single" bind:value={captionMode} disabled={batch.busy}>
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
              disabled={batch.busy}
              class="cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium uppercase transition-colors disabled:opacity-50 {active
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border bg-card text-muted-foreground hover:text-foreground'}"
              onclick={() => toggleFormat(fmt)}
            >
              .{fmt}
            </button>
          {/each}
          <div class="ml-auto flex flex-wrap items-center gap-3">
            <Hint
              text="Aligns every word precisely to the speech across 73 languages"
              stripTriggerAttrs
            >
              {#snippet children(props)}
                <label
                  {...props}
                  class="text-muted-foreground flex cursor-pointer items-center gap-1.5 text-xs"
                >
                  <Checkbox bind:checked={tightWordSync} disabled={batch.busy || settingUp} />
                  Precise Sync
                </label>
              {/snippet}
            </Hint>
            <Hint
              text="Extends each word or line's end time to match the start of the next cue so there are no gaps in the editing timeline"
              stripTriggerAttrs
            >
              {#snippet children(props)}
                <label
                  {...props}
                  class="text-muted-foreground flex cursor-pointer items-center gap-1.5 text-xs"
                >
                  <Checkbox bind:checked={gapless} disabled={batch.busy} />
                  No Gaps
                </label>
              {/snippet}
            </Hint>
            {#if Boolean(selectedModel?.supportsTranslation)}
              <label class="text-muted-foreground flex cursor-pointer items-center gap-1.5 text-xs">
                <Checkbox bind:checked={translateToEnglish} disabled={batch.busy} />
                Translate To English
              </label>
            {/if}
          </div>
        </div>
      </div>

      {#if isDesktopRuntime && showAlignerCard && aligner}
        <div
          class="border-border bg-card flex flex-col gap-1.5 rounded-xl border py-2 pr-2 pl-2.5 text-xs sm:col-span-2"
        >
          <div class="flex min-h-7 items-center justify-between gap-2">
            <div class="min-w-0 flex-1">
              <p class="text-foreground truncate font-medium">
                {aligner.label} ({formatBytes(aligner.sizeBytes)})
              </p>
              <p class="text-muted-foreground text-[11px] leading-snug">
                Required for precise sync.
              </p>
              {#if aligner.binaryReady === false && !aligner.buildToolsAvailable}
                <p class="text-[11px] leading-snug text-amber-500">
                  Missing build tools: requires git, cmake, and a C++ compiler.
                </p>
              {/if}
            </div>
            <div class="flex shrink-0 items-center gap-0.5">
              {#if settingUp && downloadTarget === "aligner"}
                <Hint text={cancellingDownload ? "Cancelling..." : "Cancel FuseAlign setup"}>
                  {#snippet children(props)}
                    <Button
                      {...props}
                      variant="outline"
                      size="icon-sm"
                      class="shrink-0"
                      aria-label="Cancel FuseAlign setup"
                      disabled={cancellingDownload}
                      onclick={() => handleCancelDownload("aligner")}
                    >
                      <HugeiconsIcon icon={Cancel01Icon} size={15} />
                    </Button>
                  {/snippet}
                </Hint>
              {:else if aligner.binaryReady === false}
                <Hint
                  text={aligner.buildToolsAvailable
                    ? "Build FuseAlign CLI"
                    : "Requires git, cmake, and a C++ compiler"}
                  stripTriggerAttrs={!aligner.buildToolsAvailable}
                >
                  {#snippet children(props)}
                    <span
                      {...aligner.buildToolsAvailable ? {} : props}
                      class="inline-flex shrink-0"
                    >
                      <Button
                        {...aligner.buildToolsAvailable ? props : {}}
                        size="icon-sm"
                        class="shrink-0"
                        aria-label="Build FuseAlign CLI"
                        disabled={!aligner.buildToolsAvailable ||
                          settingUp ||
                          deleting ||
                          batch.busy}
                        onclick={handleSetupAligner}
                      >
                        <HugeiconsIcon icon={Download01Icon} size={15} />
                      </Button>
                    </span>
                  {/snippet}
                </Hint>
              {:else if aligner.installed}
                <Hint text="Delete aligner model">
                  {#snippet children(props)}
                    <Button
                      {...props}
                      variant="ghost"
                      size="icon-sm"
                      class="text-muted-foreground hover:text-destructive shrink-0"
                      aria-label="Delete aligner model"
                      disabled={settingUp || deleting || batch.busy}
                      onclick={() => (deleteAlignerDialogOpen = true)}
                    >
                      <HugeiconsIcon icon={Delete02Icon} size={15} />
                    </Button>
                  {/snippet}
                </Hint>
              {:else}
                <Hint text={`Download (${formatBytes(aligner.sizeBytes)})`}>
                  {#snippet children(props)}
                    <Button
                      {...props}
                      size="icon-sm"
                      class="shrink-0"
                      aria-label="Download aligner model"
                      disabled={settingUp || deleting || batch.busy}
                      onclick={handleSetupAligner}
                    >
                      <HugeiconsIcon icon={Download01Icon} size={15} />
                    </Button>
                  {/snippet}
                </Hint>
              {/if}
              {#if showAlignerSetup && !tightWordSync && !settingUp}
                <Button
                  variant="ghost"
                  size="icon-sm"
                  class="text-muted-foreground hover:text-foreground shrink-0"
                  aria-label="Dismiss FuseAlign setup"
                  onclick={() => (showAlignerSetup = false)}
                >
                  <HugeiconsIcon icon={Cancel01Icon} size={14} />
                </Button>
              {/if}
            </div>
          </div>
          {#if settingUp && downloadTarget === "aligner" && setupProgress}
            <div class="flex flex-col gap-1.5 pr-1 pb-0.5">
              <div class="flex items-center justify-between text-xs">
                <span class="truncate font-medium">{setupProgress.message}</span>
                {#if setupProgress.percent !== undefined}
                  <span class="text-muted-foreground tabular-nums">{setupProgress.percent}%</span>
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
        </div>
      {/if}

      <div class="flex flex-col gap-1.5 sm:col-span-2">
        <span class="text-muted-foreground text-xs font-medium">Output Folder</span>
        <div class="flex items-center gap-2">
          <Input
            bind:value={
              () => outputDir ?? "",
              (v) => {
                const next = v.trim() || null;
                outputDir = next;
                outputDirIsCustom = Boolean(next);
              }
            }
            disabled={batch.busy}
            placeholder="Same folder as source file"
            class="h-8 font-mono text-xs md:text-xs"
          />
          <Button
            variant="outline"
            size="icon"
            aria-label="Choose output folder"
            disabled={batch.busy}
            onclick={handlePickOutputFolder}
          >
            <HugeiconsIcon icon={Folder01Icon} size={14} />
          </Button>
        </div>
      </div>
    </section>

    <div class="flex items-center justify-end gap-2">
      {#if batch.busy}
        <Button
          variant="destructive"
          size="sm"
          disabled={batch.starting || batch.cancelling}
          onclick={handleCancel}
        >
          <HugeiconsIcon icon={Cancel01Icon} size={14} />
          {batch.cancelling ? "Cancelling..." : "Cancel"}
        </Button>
      {:else}
        <Button variant="ghost" size="icon" aria-label="Clear" onclick={handleReset}>
          <HugeiconsIcon icon={Cancel01Icon} size={14} />
        </Button>
        <Button
          class="px-3.5"
          disabled={!toolReady || probing || settingUp || deleting || isUpdating}
          onclick={handleStart}
        >
          {batch.action === "repeat"
            ? "Transcribe again"
            : batch.action === "retry"
              ? "Retry failed"
              : batch.action === "remaining"
                ? "Run remaining"
                : "Transcribe"}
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
            {#each visibleSegments as entry (entry.key)}
              <Hint text="Click to copy line">
                {#snippet children(props)}
                  <button
                    {...props}
                    type="button"
                    class="hover:bg-accent/50 flex cursor-pointer items-start gap-3 rounded-md px-2.5 py-2 text-left transition-colors"
                    onclick={() => copyText(entry.seg.text, `seg-${entry.key}`)}
                  >
                    <span
                      class="text-muted-foreground min-w-18 shrink-0 font-mono text-[11px] tabular-nums"
                    >
                      {formatTimestampMs(entry.seg.startMs)}
                    </span>
                    <span class="text-foreground min-w-0 flex-1 text-xs leading-relaxed">
                      {entry.seg.text}
                    </span>
                    {#if copiedHint === `seg-${entry.key}`}
                      <span class="text-muted-foreground shrink-0 text-[10px]">Copied</span>
                    {/if}
                  </button>
                {/snippet}
              </Hint>
            {/each}
          </div>
          {#if filteredSegments.length > visibleSegmentLimit}
            <div class="flex justify-center py-2">
              <Button
                variant="outline"
                size="sm"
                onclick={() => (visibleSegmentLimit += TRANSCRIPT_PAGE_SIZE)}
              >
                Show {Math.min(TRANSCRIPT_PAGE_SIZE, filteredSegments.length - visibleSegmentLimit)}
                more ({filteredSegments.length - visibleSegmentLimit} remaining)
              </Button>
            </div>
          {/if}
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

<Dialog.Root
  open={deleteConfirmDialogOpen}
  onOpenChange={(open) => {
    if (!deleting) deleteConfirmDialogOpen = open;
  }}
>
  <Dialog.Content
    class="w-[calc(100%-2rem)] max-w-sm"
    showCloseButton={!deleting}
    onEscapeKeydown={(e) => {
      if (deleting) e.preventDefault();
    }}
    onInteractOutside={(e) => {
      if (deleting) e.preventDefault();
    }}
  >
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

<Dialog.Root
  open={deleteAlignerDialogOpen}
  onOpenChange={(open) => {
    if (!deleting) deleteAlignerDialogOpen = open;
  }}
>
  <Dialog.Content
    class="w-[calc(100%-2rem)] max-w-sm"
    showCloseButton={!deleting}
    onEscapeKeydown={(e) => {
      if (deleting) e.preventDefault();
    }}
    onInteractOutside={(e) => {
      if (deleting) e.preventDefault();
    }}
  >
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
