# PostKit

Desktop toolkit for local transcription, stem separation, and HDR → SDR video conversion, built with **Electron**, **Effect**, **Svelte 5**, and **FFmpeg**.

## Features

- **Premiere Pro integration** with a UXP panel for sending clips to PostKit and returning results to the Project panel or timeline.
- **Color-accurate HDR → SDR tone mapping** using Vulkan `libplacebo` when available, with automatic CPU `zscale` + `tonemap` fallback (`Natural`, `BT.2446a`, `Spline`, `Hable`, `BT.2390`, `Mobius`, `Reinhard`).
- **Hardware & software encoding** supporting **NVIDIA** (`nvenc`), **Intel** (`qsv` / `vaapi`), **AMD** (`amf` / `vaapi`), **Apple** (`videotoolbox`), and **CPU** (`libx264`, `libx265`, `prores_ks`), plus hardware-accelerated decoding (`-hwaccel auto`).
- **Formats & quality tiers**: `MP4`, `MKV`, and `MOV`, with `H.264`, `H.265`, and `ProRes 422` codecs across `Lossless`, `High`, `Balanced`, and `Low` presets.
- **Immediate cancellation & atomic writes**: Fiber interruption kills `ffmpeg` immediately and cleans up partial temporary files.
- **CI/CD-friendly FFmpeg toolchain**: Resolves `POSTKIT_FFMPEG_PATH` / `POSTKIT_FFPROBE_PATH` → managed `POSTKIT_BIN_DIR` → system `PATH`, or downloads pinned FFmpeg 9.1 static builds with SHA-256 / size verification.
- **Auto-updates**: Built-in `electron-updater` integration checks GitHub Releases (or `POSTKIT_RELEASE_URL`), downloads updates with progress, and restarts automatically.

## Premiere Pro

1. Open PostKit and go to **Settings → Premiere Pro → Enable**. Choose **Install plugin** to download it from GitHub Releases, then confirm installation in Creative Cloud Desktop.
2. In Premiere Pro 25.6 or later, open **Window → UXP Plugins → PostKit**. Choose **Copy pairing key** in PostKit Settings, paste it into the panel, and click **Connect**. Keep both apps and the panel open.
3. Select local audio or video in the Project panel or timeline. Under **Send to PostKit**, choose **Transcribe**, **Separate stems**, or **HDR to SDR** for video. PostKit opens the appropriate queue so you can review models, formats, stems, and output location before starting.
4. Choose **Send to Premiere Pro** on any completed result, including files you added directly to PostKit. Under **Settings → Premiere Pro**, choose an **Import destination** and an **Import bin**. The bin defaults to the project root. **Current import bin** uses Premiere's insertion bin at import time.

**Project panel** is the default and leaves sequences unchanged. **Timeline** requires plugin v1.1.0 or later and an open sequence. It also places audio and video on new tracks at the active sequence's playhead when the import starts. Stems from one result start together. Drag SRT captions from the Project panel onto the timeline to create a caption track.

**Send on completion** defaults to **Manual only**. **Jobs from Premiere Pro** automatically returns finished items when their original project is active. **All jobs** also imports local results into the project active at completion. If the panel disconnects or the original project changes, open the intended project and send manually. Check the Project panel before retrying an unconfirmed import.

The plugin uses whole source files. Timeline trims, effects, and track mixes are excluded. Linked audio and video referencing the same file are queued once. Each selection supports up to 100 distinct online source files on local drives. The panel skips bins, stills, merged clips, and multicam clips. Transcripts return as [SRT caption files](https://helpx.adobe.com/ca/premiere/desktop/add-text-images/insert-captions/import-caption-file-from-third-party-service.html). If you didn't export SRT, PostKit writes a separate timed SRT beside the transcript when sending. Keep imported files in place so Premiere can find them.

The plugin connects only to `http://localhost:47831`. PostKit listens on the local computer’s IPv4 and, when available, IPv6 loopback addresses. The panel uses a pairing key to exchange local paths and project identifiers with PostKit. **Disconnect** in the panel forgets its key. **Disable** in PostKit stops the listeners and revokes the key.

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

## Commands

```bash
# Install dependencies
bun install

# Start desktop app in dev mode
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
- `GITHUB_TOKEN`: Optional token for GitHub release downloads in CI.
