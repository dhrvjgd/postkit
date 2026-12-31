<script lang="ts">
  import {
    type AudioCleanupStatus,
    compatibleVideoEncoders,
    type EncoderPreference,
    type QualityPreset,
    stemsForModel,
    toneMaps,
    type ToolchainStatus,
    transcribeFormats,
    type TranscribeStatus,
    transcriptFormats,
    type TranscriptOutputFormat,
    type VideoCodec,
    type VocalSeparatorStatus,
    type Workflow,
    type WorkflowStep,
  } from "@postkit/media/rpc";

  import Hint from "#lib/components/Hint.svelte";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import { formatModelLabel } from "#lib/format.js";

  import Choice from "./Choice.svelte";

  let {
    step,
    source = "files",
    toolchain,
    cleanup,
    transcribe,
    separator,
    change,
  }: {
    step: WorkflowStep;
    source?: Workflow["source"];
    toolchain?: ToolchainStatus | null;
    cleanup?: AudioCleanupStatus | null;
    transcribe?: TranscribeStatus | null;
    separator?: VocalSeparatorStatus | null;
    change: (patch: Partial<WorkflowStep>) => void;
  } = $props();

  function choices<const T extends string>(values: readonly T[], labels?: string[]) {
    return values.map((value, i) => ({ value, label: labels?.[i] ?? value.toUpperCase() }));
  }

  const FALLBACK_LANGUAGES = [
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

  const installedCleanupModels = $derived((cleanup?.models ?? []).filter((m) => m.installed));
  const cleanupModel = $derived(
    step.type === "denoise" && step.modelId
      ? cleanup?.models.find((m) => step.type === "denoise" && m.id === step.modelId)
      : null,
  );
  const installedTranscribeModels = $derived((transcribe?.models ?? []).filter((m) => m.installed));
  const installedSeparatorModels = $derived((separator?.models ?? []).filter((m) => m.installed));
  const model = $derived(
    step.type === "transcribe"
      ? transcribe?.models.find((m) => step.type === "transcribe" && m.id === step.modelId)
      : null,
  );
  const separatorModel = $derived(
    step.type === "isolate"
      ? separator?.models.find((m) => step.type === "isolate" && m.id === step.modelId)
      : null,
  );
  const languageOptions = $derived([
    { value: "auto", label: "Auto-detect" },
    ...(model?.supportedLanguages?.length
      ? model.supportedLanguages.map((l) => ({ value: l.code, label: l.name }))
      : FALLBACK_LANGUAGES),
  ]);
  const activeFormats = $derived(step.type === "transcribe" ? transcribeFormats(step) : []);
  const alignerMissing = $derived(
    step.type === "transcribe" &&
      Boolean(step.tightWordSync) &&
      Boolean(transcribe?.aligner) &&
      (!transcribe?.aligner?.installed || transcribe.aligner.binaryReady === false),
  );

  function modelOptions(
    installed: ReadonlyArray<{ id: string; label: string; sizeBytes: number }>,
    currentId: string | undefined,
  ) {
    if (!installed.length) return [{ value: "", label: "No models downloaded" }];
    const items = installed.map((m) => ({
      value: m.id,
      label: formatModelLabel(m.label, m.sizeBytes),
      disabled: false,
    }));
    if (!currentId || !installed.some((m) => m.id === currentId)) {
      return [{ value: "", label: "Select model…", disabled: true }, ...items];
    }
    return items;
  }

  function normalizeEncoderPreference(
    pref: EncoderPreference | undefined,
    codec: VideoCodec,
    quality: QualityPreset,
  ): EncoderPreference {
    const current = pref ?? "auto";
    if (current === "auto" || current === "cpu") return current;
    return compatibleVideoEncoders(toolchain?.hardwareEncoders ?? [], codec, quality).some(
      (hw) => current === "gpu" || hw.backend === current,
    )
      ? current
      : "auto";
  }

  function toggleFormat(fmt: TranscriptOutputFormat) {
    if (step.type !== "transcribe") return;
    const current = transcribeFormats(step);
    const next = current.includes(fmt)
      ? current.length > 1
        ? current.filter((f) => f !== fmt)
        : current
      : [...current, fmt];
    change({ formats: next, format: next[0] });
  }
</script>

<div class="border-border mt-2 grid grid-cols-2 gap-3 border-t pt-3 pb-1 text-xs">
  {#if step.type === "combine"}
    <div class="col-span-2">
      {#if source === "timeline"}
        <Choice
          label="Timeline layers"
          value={step.premiereScope ?? "selected"}
          options={choices(
            ["selected", "timeline"],
            ["Selected clips (first to last)", "Entire timeline (start to end)"],
          )}
          change={(premiereScope) => change({ premiereScope })}
        />
        <p class="text-muted-foreground mt-1.5">
          {(step.premiereScope ?? "selected") === "selected"
            ? "Exports only the audio clips you select in Premiere, from first to last, keeping cuts, gaps and effects."
            : "Exports all audible tracks from start to end, keeping cuts, gaps and effects."}
        </p>
      {:else}
        <Choice
          label="Clip order"
          value={step.mode}
          options={choices(["append", "mix"], ["One after another", "Mix together from the start"])}
          change={(mode) => change({ mode })}
        />
        <p class="text-muted-foreground mt-1.5">
          {step.mode === "append"
            ? "Drag files into playback order above."
            : "All tracks start together and play to the end of the longest clip."}
        </p>
      {/if}
    </div>
  {:else if step.type === "denoise"}
    <Choice
      label="Model"
      value={step.modelId && installedCleanupModels.some((m) => m.id === step.modelId)
        ? step.modelId
        : ""}
      disabled={!installedCleanupModels.length}
      options={modelOptions(installedCleanupModels, step.modelId)}
      change={(modelId) => {
        if (!modelId) return;
        const nextModel = modelId as Extract<WorkflowStep, { type: "denoise" }>["modelId"];
        change({
          modelId: nextModel,
          device: nextModel === "deepfilternet3" ? "cpu" : "auto",
        });
      }}
    />
    {#if step.modelId === "deepfilternet3" || !step.modelId}
      <Choice
        label="Device"
        value={step.modelId === "deepfilternet3" && !cleanupModel?.installed ? "missing" : "cpu"}
        disabled
        options={[
          step.modelId === "deepfilternet3" && !cleanupModel?.installed
            ? { value: "missing", label: "Model not downloaded" }
            : { value: "cpu", label: "CPU" },
        ]}
        change={() => {}}
      />
    {:else if cleanup?.devices?.length}
      {#if !cleanup.crispAsrBinaryReady}
        <Choice
          label="Device"
          value="missing"
          disabled
          options={[
            {
              value: "missing",
              label: cleanupModel?.installed ? "Runtime not installed" : "Model not downloaded",
            },
          ]}
          change={() => {}}
        />
      {:else}
        <Choice
          label="Device"
          value={step.device ?? "auto"}
          options={cleanup.devices.map((opt) => ({
            value: opt.id,
            label: opt.available || !opt.reason ? opt.label : `${opt.label} · ${opt.reason}`,
            disabled: !opt.available,
          }))}
          change={(device) => change({ device })}
        />
      {/if}
    {/if}
    {#if step.modelId === "deepfilternet3"}
      <label class="col-span-2 flex flex-col gap-2">
        <span>Max noise reduction · {step.attenuationDb ?? 100} dB</span>
        <input
          type="range"
          class="accent-primary w-full cursor-pointer"
          min="1"
          max="100"
          value={step.attenuationDb ?? 100}
          oninput={(e) => change({ attenuationDb: e.currentTarget.valueAsNumber })}
        />
      </label>
    {:else if !step.modelId}
      <label class="col-span-2 flex flex-col gap-2">
        <span>Noise reduction (FFmpeg fallback) · {step.reduction} dB</span>
        <input
          type="range"
          class="accent-primary w-full cursor-pointer"
          min="1"
          max="40"
          value={step.reduction}
          oninput={(e) => change({ reduction: e.currentTarget.valueAsNumber })}
        />
      </label>
    {/if}
    {#if cleanup && !installedCleanupModels.length}
      <p class="text-muted-foreground col-span-2">
        No cleanup models downloaded yet. Download Sidon v0.1 q8_0 or DeepFilterNet3 in Audio
        Cleanup to use AI noise removal.
      </p>
    {:else if cleanupModel && !cleanupModel.installed}
      <p class="text-muted-foreground col-span-2">
        The saved model is not downloaded. Choose a downloaded model or re-download it in Audio
        Cleanup.
      </p>
    {/if}
  {:else if step.type === "normalize"}
    <label class="col-span-2 flex flex-col gap-2">
      <span>Target loudness · {step.loudness} LUFS</span>
      <input
        type="range"
        class="accent-primary w-full cursor-pointer"
        min="-30"
        max="-10"
        value={step.loudness}
        oninput={(e) => change({ loudness: e.currentTarget.valueAsNumber })}
      />
      <span class="text-muted-foreground">Uses a true peak limit of −1.5 dB.</span>
    </label>
  {:else if step.type === "isolate"}
    <Choice
      label="Model"
      value={installedSeparatorModels.some((m) => m.id === step.modelId) ? step.modelId : ""}
      disabled={!installedSeparatorModels.length}
      options={modelOptions(installedSeparatorModels, step.modelId)}
      change={(modelId) => {
        if (!modelId) return;
        const nextModel = modelId as Extract<WorkflowStep, { type: "isolate" }>["modelId"];
        change({
          modelId: nextModel,
          stem: stemsForModel(nextModel).includes(step.type === "isolate" ? step.stem : "vocals")
            ? step.type === "isolate"
              ? step.stem
              : "vocals"
            : "vocals",
        });
      }}
    />
    <Choice
      label="Stem to keep"
      value={step.stem}
      options={stemsForModel(step.modelId).map((value) => ({
        value,
        label: value[0].toUpperCase() + value.slice(1),
      }))}
      change={(stem) => change({ stem })}
    />
    {#if separator?.devices?.length}
      <div class="col-span-2">
        {#if !separator.bsRoformerBinaryReady}
          <Choice
            label="Device"
            value="missing"
            disabled
            options={[
              {
                value: "missing",
                label: separatorModel?.installed ? "Runtime not installed" : "Model not downloaded",
              },
            ]}
            change={() => {}}
          />
        {:else}
          <Choice
            label="Device"
            value={step.device ?? "auto"}
            options={separator.devices.map((opt) => ({
              value: opt.id,
              label: opt.available || !opt.reason ? opt.label : `${opt.label} · ${opt.reason}`,
              disabled: !opt.available,
            }))}
            change={(device) => change({ device })}
          />
        {/if}
      </div>
    {/if}
    {#if step.modelId === "melband-roformer-deux"}
      <p class="text-muted-foreground col-span-2">Mel-Band Deux is for non-commercial use only.</p>
    {/if}
    {#if separator && !installedSeparatorModels.length}
      <p class="text-muted-foreground col-span-2">
        No Stem Separator models downloaded yet. Download one in Stem Separator to run this step.
      </p>
    {:else if separatorModel && !separatorModel.installed}
      <p class="text-muted-foreground col-span-2">
        The saved model is not downloaded. Choose a downloaded model or re-download it in Stem
        Separator.
      </p>
    {/if}
  {:else if step.type === "transcribe"}
    <Choice
      label="Whisper model"
      value={installedTranscribeModels.some((m) => m.id === step.modelId) ? step.modelId : ""}
      disabled={!installedTranscribeModels.length}
      options={modelOptions(installedTranscribeModels, step.modelId)}
      change={(modelId) => {
        if (!modelId) return;
        change({
          modelId: modelId as Extract<WorkflowStep, { type: "transcribe" }>["modelId"],
          language: "auto",
          translateToEnglish: false,
        });
      }}
    />
    {#if step.modelId === "hindi2hinglish-apex-q8_0"}
      <Choice
        label="Language"
        value="hinglish"
        disabled
        options={[{ value: "hinglish", label: "Hinglish (Roman script)" }]}
        change={() => {}}
      />
    {:else}
      <Choice
        label="Language"
        value={step.language}
        options={languageOptions}
        change={(language) => change({ language })}
      />
    {/if}
    <Choice
      label="Caption length"
      value={step.captionMode}
      options={choices(["standard", "short", "word"], ["Standard", "Short lines", "Word by word"])}
      change={(captionMode) => change({ captionMode })}
    />
    {#if transcribe?.devices?.length}
      {#if !transcribe.binaryReady}
        <Choice
          label="Device"
          value="missing"
          disabled
          options={[
            {
              value: "missing",
              label: model?.installed ? "Runtime not installed" : "Model not downloaded",
            },
          ]}
          change={() => {}}
        />
      {:else}
        <Choice
          label="Device"
          value={step.device ?? "auto"}
          options={transcribe.devices.map((opt) => ({
            value: opt.id,
            label: opt.available || !opt.reason ? opt.label : `${opt.label} · ${opt.reason}`,
            disabled: !opt.available,
          }))}
          change={(device) => change({ device })}
        />
      {/if}
    {/if}
    <div class="col-span-2 flex flex-col gap-1.5">
      <span class="text-muted-foreground text-[11px] font-medium">Output formats</span>
      <div class="flex flex-wrap items-center gap-1.5">
        {#each transcriptFormats as fmt (fmt)}
          {const active = $derived(activeFormats.includes(fmt))}
          <button
            type="button"
            aria-pressed={active}
            class="cursor-pointer rounded-md border px-2 py-1 text-[11px] font-medium uppercase transition-colors {active
              ? 'border-primary bg-primary text-primary-foreground'
              : 'border-border bg-background text-muted-foreground hover:text-foreground'}"
            onclick={() => toggleFormat(fmt)}
          >
            .{fmt}
          </button>
        {/each}
      </div>
    </div>
    <div class="col-span-2 flex flex-wrap items-center gap-x-4 gap-y-2 pt-0.5">
      <Hint text="Aligns every word precisely to the speech across 73 languages" stripTriggerAttrs>
        {#snippet children(props)}
          <label
            {...props}
            class="text-muted-foreground flex cursor-pointer items-center gap-1.5 text-xs"
          >
            <Checkbox
              checked={Boolean(step.tightWordSync)}
              onCheckedChange={(checked) => change({ tightWordSync: Boolean(checked) })}
            />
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
            <Checkbox
              checked={Boolean(step.gapless)}
              onCheckedChange={(checked) => change({ gapless: Boolean(checked) })}
            />
            No Gaps
          </label>
        {/snippet}
      </Hint>
      {#if model?.supportsTranslation}
        <label class="text-muted-foreground flex cursor-pointer items-center gap-1.5 text-xs">
          <Checkbox
            checked={Boolean(step.translateToEnglish)}
            onCheckedChange={(checked) => change({ translateToEnglish: Boolean(checked) })}
          />
          Translate To English
        </label>
      {/if}
    </div>
    {#if transcribe && !installedTranscribeModels.length}
      <p class="text-muted-foreground col-span-2">
        No Whisper models downloaded yet. Download one in Transcribe to run this step.
      </p>
    {:else if model && !model.installed}
      <p class="text-muted-foreground col-span-2">
        The saved model is not downloaded. Choose a downloaded model or re-download it in
        Transcribe.
      </p>
    {/if}
    {#if alignerMissing}
      <p class="text-muted-foreground col-span-2">
        Set up FuseAlign in Transcribe to use precise sync.
      </p>
    {/if}
  {:else if step.type === "hdr-to-sdr"}
    {const compatible = $derived(
      compatibleVideoEncoders(toolchain?.hardwareEncoders ?? [], step.codec, step.quality),
    )}
    {const codecChoices = $derived(
      step.format === "mov"
        ? choices(["h264", "h265", "prores"], ["H.264", "H.265", "ProRes 422"])
        : choices(["h264", "h265"], ["H.264", "H.265"]),
    )}
    <Choice
      label="Container"
      value={step.format}
      options={choices(["mp4", "mkv", "mov"])}
      change={(format) => {
        if (step.type !== "hdr-to-sdr") return;
        const nextCodec = step.codec === "prores" && format !== "mov" ? "h264" : step.codec;
        change({
          format,
          codec: nextCodec,
          encoderPreference: normalizeEncoderPreference(
            step.encoderPreference,
            nextCodec,
            step.quality,
          ),
        });
      }}
    />
    <Choice
      label="Codec"
      value={step.codec}
      options={codecChoices}
      change={(codec) => {
        if (step.type !== "hdr-to-sdr") return;
        change({
          codec,
          format: codec === "prores" ? "mov" : step.format,
          encoderPreference: normalizeEncoderPreference(
            step.encoderPreference,
            codec,
            step.quality,
          ),
        });
      }}
    />
    <Choice
      label="Tone mapping"
      value={step.toneMap}
      options={choices(toneMaps, [
        "Natural",
        "BT.2446a",
        "Spline",
        "Hable",
        "BT.2390",
        "Mobius",
        "Reinhard",
      ])}
      change={(toneMap) => change({ toneMap })}
    />
    <Choice
      label="Quality"
      value={step.quality}
      options={choices(
        ["lossless", "high", "balanced", "low"],
        ["Lossless", "High", "Balanced", "Low"],
      )}
      change={(quality) => {
        if (step.type !== "hdr-to-sdr") return;
        change({
          quality,
          encoderPreference: normalizeEncoderPreference(
            step.encoderPreference,
            step.codec,
            quality,
          ),
        });
      }}
    />
    <div class="col-span-2">
      <Choice
        label="Encoder"
        value={step.encoderPreference ?? "auto"}
        options={[
          {
            value: "auto",
            label: compatible[0] ? `Auto (${compatible[0].vendor})` : "Auto (CPU)",
          },
          ...(toolchain?.hardwareEncoders ?? []).map((hw) => ({
            value: hw.backend as EncoderPreference,
            label: `${hw.vendor}${hw.gpuName ? ` · ${hw.gpuName}` : ""}`,
            disabled: !compatible.some((c) => c.backend === hw.backend),
          })),
          ...(step.encoderPreference &&
          !["cpu", "auto"].includes(step.encoderPreference) &&
          !toolchain?.hardwareEncoders.some((hw) => hw.backend === step.encoderPreference)
            ? [
                {
                  value: step.encoderPreference,
                  label: step.encoderPreference.toUpperCase(),
                  disabled: step.encoderPreference !== "gpu" || !compatible.length,
                },
              ]
            : []),
          {
            value: "cpu",
            label: `CPU · ${toolchain?.cpuName ?? "Software"}`,
          },
        ]}
        change={(encoderPreference) => change({ encoderPreference })}
      />
    </div>
  {:else if step.type === "export-audio"}
    <div class="col-span-2">
      <Choice
        label="Audio format"
        value={step.format}
        options={choices(
          ["wav", "flac", "mp3"],
          ["WAV · 24-bit", "FLAC · Lossless", "MP3 · High quality"],
        )}
        change={(format) => change({ format })}
      />
    </div>
  {:else if step.type === "premiere"}
    <div class="col-span-2">
      <Choice
        label="Project panel"
        value={step.destination}
        options={choices(["root", "current-bin"], ["Project root", "Current bin"])}
        change={(destination) => change({ destination })}
      />
      <p class="text-muted-foreground mt-1.5">
        Imports final files into the original project. Transcripts return as SRT captions.
      </p>
    </div>
  {/if}
</div>
