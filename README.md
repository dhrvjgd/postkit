# PostKit

Minimal desktop **HDR → SDR** video converter built with **Electron**, **Effect**, **Svelte 5**, and **FFmpeg**.

## Features

- **Color-accurate HDR → SDR tone mapping** using Vulkan `libplacebo` when available, with automatic CPU `zscale` + `tonemap` fallback (`Natural`, `BT.2446a`, `Spline`, `Hable`, `BT.2390`, `Mobius`, `Reinhard`).
- **Hardware & software encoding** supporting **NVIDIA** (`nvenc`), **Intel** (`qsv` / `vaapi`), **AMD** (`amf` / `vaapi`), **Apple** (`videotoolbox`), and **CPU** (`libx264`, `libx265`, `prores_ks`), plus hardware-accelerated decoding (`-hwaccel auto`).
- **Formats & quality tiers**: `MP4`, `MKV`, and `MOV`, with `H.264`, `H.265`, and `ProRes 422` codecs across `Lossless`, `High`, `Balanced`, and `Low` presets.
- **Immediate cancellation & atomic writes**: Fiber interruption kills `ffmpeg` immediately and cleans up partial temporary files.
- **CI/CD-friendly FFmpeg toolchain**: Resolves `POSTKIT_FFMPEG_PATH` / `POSTKIT_FFPROBE_PATH` → managed `POSTKIT_BIN_DIR` → system `PATH`, or downloads pinned FFmpeg 9.1 static builds with SHA-256 / size verification.
- **Auto-updates**: Built-in `electron-updater` integration checks GitHub Releases (or `POSTKIT_RELEASE_URL`), downloads updates with progress, and restarts automatically.

## Prerequisites

- [Bun](https://bun.sh) 1.5+
- Node.js 22+ (used by Electron's build tooling)

## Commands

```bash
# Install dependencies
bun install

# Start desktop app in dev mode
bun run dev

# Install/verify FFmpeg & FFprobe headlessly (great for CI/CD)
bun run ffmpeg:install

# Run tests & typechecks
bun test apps/desktop/src/main/updater.test.ts
bun test packages/media/src/media.test.ts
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

[windows-build.yml](.github/workflows/windows-build.yml) runs on `windows-latest` when pushing a version tag such as `v0.1.0`, builds the NSIS installer and updater metadata (`apps/desktop/dist/**`), and publishes a GitHub Release. Published builds read update metadata from `https://github.com/<owner>/<repo>/releases/latest/download`, so installed Windows builds auto-update.

## Environment Variables

- `POSTKIT_RELEASE_URL`: Runtime override for the update feed base URL (for example `https://github.com/<owner>/<repo>/releases/latest/download`). In development, setting it enables update checks against that feed.
- `POSTKIT_FFMPEG_PATH` / `POSTKIT_FFPROBE_PATH`: Pin explicit binary paths.
- `POSTKIT_BIN_DIR`: Custom directory for downloaded binaries (ideal for CI caching).
- `POSTKIT_FORCE_MANAGED_FFMPEG=1`: Skip system `PATH` lookup and use the managed install.
- `POSTKIT_DISABLE_PROBE_CACHE=1`: Bypass the cached GPU/Vulkan startup probe.
- `GITHUB_TOKEN`: Optional token for GitHub release downloads in CI.
