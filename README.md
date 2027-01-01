# PostKit

Desktop toolkit for local audio cleanup, transcription, stem separation, and HDR → SDR video conversion, built with **Electron**, **Effect**, **Svelte 5**, and **FFmpeg**.

## Features

- **Workflows** for running saved, ordered steps on local files or the active Premiere Pro timeline.
- **Premiere Pro integration** with a UXP panel for sending clips to PostKit and returning results to the Project panel or timeline.
- **Color-accurate HDR → SDR tone mapping** using Vulkan `libplacebo` when available, with automatic CPU `zscale` + `tonemap` fallback (`Natural`, `BT.2446a`, `Spline`, `Hable`, `BT.2390`, `Mobius`, `Reinhard`).
- **Hardware & software encoding** supporting **NVIDIA** (`nvenc`), **Intel** (`qsv` / `vaapi`), **AMD** (`amf` / `vaapi`), **Apple** (`videotoolbox`), and **CPU** (`libx264`, `libx265`, `prores_ks`), plus hardware-accelerated decoding (`-hwaccel auto`).
- **Formats & quality tiers**: `MP4`, `MKV`, and `MOV`, with `H.264`, `H.265`, and `ProRes 422` codecs across `Lossless`, `High`, `Balanced`, and `Low` presets.
- **Safe exports** use hard links or an exclusive rename to publish finished files without overwriting existing ones. On restart, PostKit checks for abandoned temporary copies and removes those it can verify. On drives that support neither operation, an output can appear while copying and a crash can leave an incomplete file.
- **CI/CD-friendly FFmpeg toolchain**: Resolves `POSTKIT_FFMPEG_PATH` / `POSTKIT_FFPROBE_PATH` → managed `POSTKIT_BIN_DIR` → system `PATH`, or downloads pinned FFmpeg 9.1 static builds with SHA-256 / size verification.
- **Auto-updates**: Built-in `electron-updater` integration checks GitHub Releases (or `POSTKIT_RELEASE_URL`), downloads updates with progress, and restarts automatically.

## Workflows

Open **Workflows** at the top of the sidebar. New workflows start empty with **Add step** open. Give the workflow a name and choose an input. Click a step to add it or drag it into position. Click an existing step to change its settings. Use the grips to reorder steps and files, or focus a grip and press ↑ or ↓.

- **Local files** accepts audio or video. Drop files or use the picker. Each file runs separately until **Combine audio** joins the clips in list order or mixes them from the same start time. **Combine audio** stays inactive until 2 or more files with audio are attached. Put **Audio Cleanup** before combining to clean each clip independently. Without an output folder selection, results go beside the first input.
- **Premiere** appears when the panel connects and is the default input for a new workflow while connected. Full-timeline workflows require panel v1.2.0 or later. To use **Selected clips**, install PostKit v0.4.1 or later and panel v1.2.1 or later. The run shows the sequence name and scope once PostKit receives its audio. By default it renders the entire active sequence as one temporary WAV with Premiere’s cuts, gaps, fades and effects. Mute tracks you want to exclude. Add **Combine audio** to choose between **Selected clips (first to last)** (isolates selected timeline audio clips on a temporary sequence clone, keeping cuts, gaps and effects) and **Entire timeline (start to end)**. Selected-layer export checks track mute state rather than track solo state, so unsoloed tracks that are not muted are still included unless excluded by selection. PostKit looks for the installed Waveform Audio preset. If it cannot locate one, use **Choose preset** to select a WAV export preset (`.epr`). The default output folder is **Downloads / PostKit**.

For captions, try **Premiere → Audio Cleanup → Transcribe → Send to Premiere Pro**. Skip audio cleanup if Premiere already handles it. Save the workflow once in PostKit, then click **Start `<name>`** under **Timeline workflows** in the Premiere panel for each new edit. Keep PostKit and the panel open. You can also start any workflow with **Run workflow** in PostKit. Saving stores the steps, source type and output settings. Local input files and the current sequence are selected at run time.

**Audio Cleanup** uses **Sidon v0.1 q8_0** (via CrispASR) or **DeepFilterNet3** (via DeepFilterNetPlus on x64/macOS and upstream DeepFilterNet v0.5.6 on Linux arm64) and falls back to FFmpeg’s adaptive FFT filter (`afftdn`) when no model is selected. Normalize loudness uses a LUFS target. **Stem Separator** passes one selected stem to the next step and lets you choose the processing device. Install the selected models in **Audio Cleanup**, **Stem Separator**, or **Transcribe** before running those steps (and FuseAlign in **Transcribe** if you enable **Precise sync**). **HDR to SDR** requires local video, must come first, and supports choosing an encoder preference. **Transcribe** supports multiple output formats (`.srt`, `.vtt`, `.txt`, `.json`), **Caption length**, **Translate to English**, **Precise sync**, **No gaps**, and device selection. **Transcribe** and **Export audio** finish processing and can be followed by **Send to Premiere Pro**.

PostKit checks the selected models, runtimes and devices before requesting a timeline export. If a step requires an unavailable GPU, choose **Edit step** and switch **Device** to **Auto** or **CPU**.

The **Output** preview lists the formats and file counts PostKit will save. **HDR to SDR** keeps one video per input even when later steps combine or process the audio. Add **Export audio** to choose WAV, FLAC or MP3. PostKit adds a number to filenames to avoid overwriting existing files.

**Send to Premiere Pro** imports the results into the selected Project panel bin. When it follows **Transcribe**, only SRT captions go to Premiere. PostKit saves an extra SRT if needed. Workflow imports are independent of the standalone tools’ automatic send and timeline placement settings. If the import fails, the saved files remain available in PostKit. For Selected clips, the rendered audio starts at the first selected clip, so place range-relative captions at that point in the edit; use Entire timeline when you need captions timed from sequence start. Cancelling stops the workflow. If Premiere is already rendering, cancel the export there; PostKit waits for the panel's acknowledgement before removing its temporary WAV. If the connection is closed or the render times out without acknowledgement, PostKit retains the temporary folder and shows its path so it can be cleaned up after Premiere stops rendering. If a temporary sequence cannot be removed, PostKit reports a cleanup warning without discarding a successful render.

## Batch retries

In Audio Cleanup, Transcribe, Stem Separator and HDR to SDR, use **Run remaining** after a cancellation or **Retry failed** after an error. PostKit keeps completed results and skips them on retry so they won't be sent to Premiere twice.

## Audio Cleanup

Open **Audio Cleanup** to install and run dedicated speech denoising models:

- **Sidon v0.1 q8_0** (powered by CrispASR; 16 kHz → 48 kHz mono restoration for heavy noise and reverb).
- **DeepFilterNet3** (built-in CPU binary; fast 48 kHz everyday noise suppression).

Model and runtime downloads can be cancelled mid-flight and clean up partial files automatically.

## Storage

Open **Storage** in the sidebar to inspect disk usage across downloaded models and runtimes (Transcribe, FuseAlign, Stem Separator, and Audio Cleanup) and delete individual models or unused runtimes. Click **Delete**, check the name and size, then confirm. PostKit protects runtimes while installed models depend on them.

## Premiere Pro

1. Open PostKit and go to **Settings → Premiere Pro → Enable**. Choose **Install plugin** to download it from GitHub Releases, then confirm installation in Creative Cloud Desktop.
2. In Premiere Pro 25.6 or later, open **Window → UXP Plugins → PostKit**. Choose **Copy pairing key** in PostKit Settings, paste it into the panel, and click **Connect**. Keep both apps and the panel open.
3. Select local audio or video in the Project panel or timeline. Under **Send to PostKit**, choose **Transcribe**, **Audio Cleanup**, **Separate stems**, or **HDR to SDR** for video. Audio Cleanup appears when the connected desktop app supports it. PostKit opens the appropriate queue so you can review models, formats, stems, and output location before starting.
4. Choose **Send to Premiere Pro** on any completed result, including files you added directly to PostKit. Under **Settings → Premiere Pro**, choose an **Import destination** and an **Import bin**. The bin defaults to the project root. **Current import bin** uses Premiere's insertion bin at import time.

**Project panel** is the default and leaves sequences unchanged. **Timeline** requires plugin v1.1.0 or later and an open sequence. It also places audio and video on new tracks at the active sequence's playhead when the import starts. Stems from one result start together. Drag SRT captions from the Project panel onto the timeline to create a caption track.

**Send on completion** defaults to **Manual only**. **Jobs from Premiere Pro** automatically returns finished items when their original project is active. **All jobs** also imports local results into the project active at completion. If the panel disconnects or the original project changes, open the intended project and send manually. Check the Project panel before retrying an unconfirmed import.

The **Send to PostKit** clip actions use whole source files. Timeline trims, effects, and track mixes are excluded from those actions. Use a [Premiere timeline workflow](#workflows) for the edited audio mix. Linked audio and video referencing the same file are queued once. Each selection supports up to 100 distinct online source files on local drives. The panel skips bins, stills, merged clips, and multicam clips. Transcripts return as [SRT caption files](https://helpx.adobe.com/ca/premiere/desktop/add-text-images/insert-captions/import-caption-file-from-third-party-service.html). If you didn't export SRT, PostKit writes a separate timed SRT beside the transcript when sending. Keep imported files in place so Premiere can find them.

The plugin connects only to `http://localhost:47831`. PostKit listens on the local computer’s IPv4 and, when available, IPv6 loopback addresses. The panel uses a pairing key to exchange local paths, project and sequence identifiers, and saved timeline workflow names and run status with PostKit. **Disconnect** in the panel forgets its key. **Disable** in PostKit stops the listeners and revokes the key.

If Premiere reports “Manifest entry not found” during pairing, update PostKit first, then update the plugin in **Settings → Premiere Pro** and reopen the panel. Older desktop builds reject the plugin’s `localhost` address. If the connection still fails, check that port 47831 is free. [Adobe documents HTTP restrictions on macOS](https://developer.adobe.com/premiere/uxp/resources/recipes/network/). Loopback connectivity there is unverified.

### Plugin updates

PostKit checks GitHub when you open Settings with the integration enabled. **Check for updates** refreshes the result immediately. The panel reports its version when connected. If a newer compatible version is available, choose **Update plugin**, confirm in Creative Cloud, and reopen the panel. While disconnected, PostKit shows the last reported version.

The first download requires internet access. PostKit verifies the size and SHA-256 digest against the [GitHub release asset](https://docs.github.com/en/rest/releases/releases) and caches the installer for offline reuse. Media processing and project imports stay local.

### Releasing the plugin independently

The [Premiere workflow](.github/workflows/premiere.yml) publishes `PostKit.ccx` and `SHA256SUMS.txt` separately from the desktop and Whisper Vulkan releases. Desktop builds exclude CCX files. The plugin workflow leaves GitHub's latest release designation unchanged so the desktop updater keeps its own feed.

1. Set the stable `X.Y.Z` version in [the plugin manifest](plugins/premiere/manifest.json) and commit the changes.
2. Run **Release Premiere Pro plugin** in GitHub Actions on that commit's branch, or push its matching tag, for example `premiere-v1.0.0`. Use a new version for each release.
3. Confirm the plugin appears in PostKit Settings. This desktop version selects the highest stable `premiere-v1.x.y` release with a verified installer. Reserve a new major version for incompatible bridge changes.

For local testing, run `bun run premiere:build`, then open [the independent installer](https://developer.adobe.com/premiere/uxp/plugins/distribution/install/) at `plugins/premiere/dist/PostKit.ccx`, or load the bundled folder at `plugins/premiere/dist/unpacked` with the [UXP Developer Tool](https://developer.adobe.com/premiere/uxp/introduction/essentials/dev-tools/).

## Prerequisites

- [Bun](https://bun.sh) 1.5+
- CMake 3.15+ and a C compiler for desktop development, builds, and media tests. These commands build the native rename helper automatically. The packaged app includes it.

## Commands

```bash
# Install dependencies
bun install

# Start desktop app in dev mode (the Premiere tab is available even when disconnected)
bun run dev

# Install/verify FFmpeg & FFprobe headlessly (great for CI/CD)
bun run ffmpeg:install

# Run tests & typechecks
bun run test
bun run check-types

# Build desktop production bundle
bun run build

# Package installers for the current platform
bun run -F @postkit/desktop build:unpack
bun run -F @postkit/desktop build:win
bun run -F @postkit/desktop build:mac
bun run -F @postkit/desktop build:linux
```

## Windows CI & Releases

[The desktop workflow](.github/workflows/build.yml) runs on `windows-latest` when pushing a version tag such as `v0.1.0`, builds the NSIS installer and updater metadata (`apps/desktop/dist/**`), and creates a draft GitHub Release. Published builds read update metadata from `https://github.com/<owner>/<repo>/releases/latest/download`, so installed Windows builds auto-update.

## Environment Variables

- `POSTKIT_RELEASE_URL`: Runtime override for the update feed base URL (for example `https://github.com/<owner>/<repo>/releases/latest/download`). In development, setting it enables update checks against that feed.
- `POSTKIT_FFMPEG_PATH` / `POSTKIT_FFPROBE_PATH`: Pin explicit binary paths.
- `POSTKIT_BIN_DIR`: Custom directory for downloaded binaries (ideal for CI caching).
- `POSTKIT_FORCE_MANAGED_FFMPEG=1`: Skip system `PATH` lookup and use the managed install.
- `POSTKIT_DISABLE_PROBE_CACHE=1`: Bypass the cached GPU/Vulkan startup probe.
- `POSTKIT_CLEANUP_DIR`: Custom directory for Audio Cleanup models and runtimes.
- `POSTKIT_CRISPASR_PATH`: Pin an explicit CrispASR binary path.
- `POSTKIT_WHISPER_DIR`: Custom directory for Whisper models, runtime, and FuseAlign.
- `POSTKIT_WHISPER_PATH`: Pin an explicit `whisper-cli` binary path.
- `POSTKIT_FUSEALIGN_PATH`: Pin an explicit `fusealign-cli` binary path.
- `POSTKIT_SEPARATION_MODELS_DIR`: Custom directory for Stem Separator models.
- `POSTKIT_BSROFORMER_PATH`: Pin an explicit BSRoformer.cpp binary path.
- `GITHUB_TOKEN`: Optional token for GitHub release downloads in CI.
