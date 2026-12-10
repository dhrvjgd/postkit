import type { BatchConvertResult, PostkitRPCSchema, ProbeFileResult } from "@postkit/media";
import type { Cause as EffectCause, Exit as EffectExit, Fiber as EffectFiber } from "effect";

import { createAppUpdaterController } from "./updater.js";

if (process.platform === "linux" && !process.env["GTK_USE_PORTAL"]) {
  // Bun's process.env mutations don't update libc environ; GDK reads getenv("GTK_USE_PORTAL")
  // when routing GtkFileChooserNative through xdg-desktop-portal (e.g. Folio/GTK portal).
  process.env["GTK_USE_PORTAL"] = "1";
  try {
    const { dlopen, FFIType } = await import("bun:ffi");
    const libc = dlopen("libc.so.6", {
      setenv: {
        args: [FFIType.cstring, FFIType.cstring, FFIType.i32],
        returns: FFIType.i32,
      },
    });
    libc.symbols.setenv(Buffer.from("GTK_USE_PORTAL\0"), Buffer.from("1\0"), 0);
  } catch {
    // Non-glibc Linux or restricted FFI environment; fall back to default GTK behavior.
  }
}

const {
  convertBatchHdrToSdr,
  ensureToolchain,
  getToolchainStatus,
  probeVideosSettled,
  ToolchainLive,
} = await import("@postkit/media");
const { Cause, Effect, Exit, Fiber } = await import("effect");
const {
  default: Electrobun,
  BrowserView,
  BrowserWindow,
  BuildConfig,
  Updater,
  Utils,
} = await import("electrobun/main");
const { existsSync } = await import("node:fs");
const { homedir } = await import("node:os");
const { dirname, resolve } = await import("node:path");

function normalizeNativePath(filePath: string): string {
  const trimmed = filePath.trim();
  if (process.platform === "win32" && /^[A-Za-z]:$/.test(trimmed)) {
    return `${trimmed}\\`;
  }
  return resolve(trimmed);
}

const activeJobs = new Map<string, EffectFiber.Fiber<BatchConvertResult, unknown>>();
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

const updaterController = createAppUpdaterController({
  updater: Updater,
  hasActiveJobs: () => activeJobs.size > 0,
  onStateChange: (nextState) => {
    try {
      rpc.send.appUpdateState(nextState);
    } catch {
      // Ignore if webview RPC is not ready or window is closing.
    }
  },
});

function cancelAllActiveJobs() {
  for (const [jobId, fiber] of activeJobs.entries()) {
    activeJobs.delete(jobId);
    Effect.runFork(Fiber.interrupt(fiber));
  }
}

// Pre-warm toolchain & hardware probe immediately so UI status resolves right away.
void Effect.runPromise(getToolchainStatus()).catch(() => {});

function formatCauseMessage(cause: EffectCause.Cause<unknown>): string {
  const squashed = Cause.squash(cause);
  if (
    squashed &&
    typeof squashed === "object" &&
    "message" in squashed &&
    typeof squashed.message === "string"
  ) {
    return squashed.message;
  }
  return Cause.pretty(cause);
}

function notifyRejectedFiles(results: readonly ProbeFileResult[]): void {
  const rejected = results.filter(
    (entry): entry is Extract<ProbeFileResult, { ok: false }> => !entry.ok,
  );
  if (rejected.length === 0) return;

  try {
    if (rejected.length === 1 && rejected[0]) {
      Utils.showNotification({
        title: "Unsupported file",
        body: `${rejected[0].fileName} is not a video file.`,
      });
      return;
    }

    const names = rejected
      .slice(0, 3)
      .map((r) => r.fileName)
      .join(", ");
    const suffix = rejected.length > 3 ? ` +${rejected.length - 3} more` : "";
    Utils.showNotification({
      title: `${rejected.length} files rejected`,
      body: `Only video files are supported: ${names}${suffix}`,
    });
  } catch {
    // Ignore notification delivery errors on environments without a notification daemon.
  }
}

const rpc = BrowserView.defineRPC<PostkitRPCSchema>({
  maxRequestTime: Infinity,
  handlers: {
    requests: {
      getToolchainStatus: async () => {
        return Effect.runPromise(getToolchainStatus());
      },

      ensureToolchain: async () => {
        await Effect.runPromise(
          ensureToolchain((progress) => {
            rpc.send.toolchainProgress(progress);
          }),
        );
        return Effect.runPromise(getToolchainStatus());
      },

      pickInputFiles: async () => {
        const selected = await Utils.openFileDialog({
          startingFolder: homedir(),
          canChooseFiles: true,
          canChooseDirectory: false,
          allowsMultipleSelection: true,
          allowedFileTypes: "*",
        });

        if (selected.length === 0) return [];

        const results = await Effect.runPromise(
          probeVideosSettled(selected).pipe(Effect.provide(ToolchainLive)),
        );
        notifyRejectedFiles(results);
        return results;
      },

      probeFiles: async ({ filePaths }) => {
        if (filePaths.length === 0) return [];
        const results = await Effect.runPromise(
          probeVideosSettled(filePaths).pipe(Effect.provide(ToolchainLive)),
        );
        notifyRejectedFiles(results);
        return results;
      },

      pickOutputFolder: async ({ startingFolder }) => {
        const selected = await Utils.openFileDialog({
          startingFolder: startingFolder ? normalizeNativePath(startingFolder) : homedir(),
          canChooseFiles: false,
          canChooseDirectory: true,
          allowsMultipleSelection: false,
        });
        return selected[0] ?? null;
      },

      startBatchConversion: async (options) => {
        const jobId = crypto.randomUUID();

        const fiber = Effect.runFork(
          convertBatchHdrToSdr(options, {
            onItemStart: (itemId) => {
              rpc.send.batchItemStart({ jobId, itemId });
            },
            onItemProgress: (itemId, progress) => {
              rpc.send.batchItemProgress({ jobId, itemId, ...progress });
            },
            onItemComplete: (itemId, result) => {
              rpc.send.batchItemComplete({ jobId, itemId, ...result });
            },
            onItemError: (itemId, message) => {
              rpc.send.batchItemError({ jobId, itemId, message });
            },
          }).pipe(Effect.provide(ToolchainLive)),
        );

        activeJobs.set(jobId, fiber);
        fiber.addObserver((exit: EffectExit.Exit<BatchConvertResult, unknown>) => {
          activeJobs.delete(jobId);
          if (Exit.isSuccess(exit)) {
            rpc.send.batchComplete({
              jobId,
              ...exit.value,
            });
            return;
          }
          const cancelled = Cause.hasInterruptsOnly(exit.cause);
          rpc.send.batchCancelled({
            jobId,
            message: cancelled ? "Conversion cancelled" : formatCauseMessage(exit.cause),
          });
        });

        return { jobId };
      },

      cancelConversion: async ({ jobId }) => {
        const fiber = activeJobs.get(jobId);
        if (!fiber) return { cancelled: false };
        activeJobs.delete(jobId);
        await Effect.runPromise(Fiber.interrupt(fiber));
        return { cancelled: true };
      },

      revealFile: async ({ filePath }) => {
        Utils.showItemInFolder(normalizeNativePath(filePath));
      },

      openFile: async ({ filePath }) => {
        return Utils.openPath(normalizeNativePath(filePath));
      },

      getUpdateState: async () => {
        return updaterController.getState();
      },

      checkForUpdate: async () => {
        return updaterController.checkForUpdate();
      },

      downloadAndInstallUpdate: async () => {
        return updaterController.downloadAndInstall();
      },
    },
    messages: {},
  },
});

const buildConfig = BuildConfig.getSync();
const windowUrl = buildConfig.isPackaged ? "views://main/index.html" : "http://localhost:5174";
const MIN_WINDOW_WIDTH = 680;
const MIN_WINDOW_HEIGHT = 680;
const retainedWindowsIcons: unknown[] = [];

function resolveWindowsIconPath(): string | null {
  const candidates = [
    resolve(dirname(process.execPath), "..", "Resources", "app.ico"),
    resolve(process.cwd(), "..", "Resources", "app.ico"),
    resolve(import.meta.dirname, "..", "assets", "icon.ico"),
    resolve(process.cwd(), "assets", "icon.ico"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

async function applyWindowsWindowIcon(windowPtr: unknown): Promise<void> {
  if (process.platform !== "win32" || !windowPtr) return;
  const iconPath = resolveWindowsIconPath();
  if (!iconPath) return;

  try {
    const { dlopen, FFIType, ptr } = await import("bun:ffi");
    const user32 = dlopen("user32.dll", {
      GetSystemMetrics: {
        args: [FFIType.i32],
        returns: FFIType.i32,
      },
      LoadImageW: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.i32, FFIType.i32, FFIType.u32],
        returns: FFIType.ptr,
      },
      SendMessageTimeoutW: {
        args: [
          FFIType.ptr,
          FFIType.u32,
          FFIType.u64,
          FFIType.ptr,
          FFIType.u32,
          FFIType.u32,
          FFIType.ptr,
        ],
        returns: FFIType.ptr,
      },
      SetClassLongPtrW: {
        args: [FFIType.ptr, FFIType.i32, FFIType.ptr],
        returns: FFIType.ptr,
      },
    });

    const IMAGE_ICON = 1;
    const LR_LOADFROMFILE = 0x0010;
    const WM_SETICON = 0x0080;
    const ICON_SMALL = 0;
    const ICON_BIG = 1;
    const SMTO_ABORTIFHUNG = 0x0002;
    const GCLP_HICON = -14;
    const GCLP_HICONSM = -34;

    const pathBuf = Buffer.from(`${iconPath}\0`, "utf16le");
    const pathPtr = ptr(pathBuf);
    const bigWidth = user32.symbols.GetSystemMetrics(11) || 32;
    const bigHeight = user32.symbols.GetSystemMetrics(12) || 32;
    const smallWidth = user32.symbols.GetSystemMetrics(49) || 16;
    const smallHeight = user32.symbols.GetSystemMetrics(50) || 16;

    const hIconBig = user32.symbols.LoadImageW(
      null,
      pathPtr,
      IMAGE_ICON,
      bigWidth,
      bigHeight,
      LR_LOADFROMFILE,
    );
    const hIconSmall = user32.symbols.LoadImageW(
      null,
      pathPtr,
      IMAGE_ICON,
      smallWidth,
      smallHeight,
      LR_LOADFROMFILE,
    );

    const hwnd = windowPtr as Parameters<typeof user32.symbols.SendMessageTimeoutW>[0];
    const resultBuf = new BigUint64Array(1);
    const resultPtr = ptr(resultBuf);

    if (hIconBig) {
      retainedWindowsIcons.push(hIconBig);
      user32.symbols.SetClassLongPtrW(hwnd, GCLP_HICON, hIconBig);
      user32.symbols.SendMessageTimeoutW(
        hwnd,
        WM_SETICON,
        ICON_BIG,
        hIconBig,
        SMTO_ABORTIFHUNG,
        1000,
        resultPtr,
      );
    }
    if (hIconSmall) {
      retainedWindowsIcons.push(hIconSmall);
      user32.symbols.SetClassLongPtrW(hwnd, GCLP_HICONSM, hIconSmall);
      user32.symbols.SendMessageTimeoutW(
        hwnd,
        WM_SETICON,
        ICON_SMALL,
        hIconSmall,
        SMTO_ABORTIFHUNG,
        1000,
        resultPtr,
      );
    }
  } catch {
    // Ignore if user32 FFI is unavailable in a restricted environment.
  }
}

const mainWindow = new BrowserWindow({
  title: "PostKit — HDR to SDR",
  url: windowUrl,
  frame: {
    width: MIN_WINDOW_WIDTH,
    height: 710,
  },
  rpc,
});

void applyWindowsWindowIcon(mainWindow.ptr);

let lastClampAttempt: { width: number; height: number; at: number } | null = null;
mainWindow.on("resize", (event) => {
  const data = (event as { data?: { width?: number; height?: number } }).data;
  const width = data?.width;
  const height = data?.height;
  if (typeof width !== "number" || typeof height !== "number") return;

  const clampedWidth = Math.max(Math.round(width), MIN_WINDOW_WIDTH);
  const clampedHeight = Math.max(Math.round(height), MIN_WINDOW_HEIGHT);
  if (clampedWidth === Math.round(width) && clampedHeight === Math.round(height)) {
    return;
  }

  const now = Date.now();
  if (
    lastClampAttempt &&
    lastClampAttempt.width === clampedWidth &&
    lastClampAttempt.height === clampedHeight &&
    now - lastClampAttempt.at < 250
  ) {
    return;
  }
  lastClampAttempt = { width: clampedWidth, height: clampedHeight, at: now };
  mainWindow.setSize(clampedWidth, clampedHeight);
});

mainWindow.on("close", () => {
  cancelAllActiveJobs();
  updaterController.dispose();
});
Electrobun.events.on("before-quit", () => {
  cancelAllActiveJobs();
  updaterController.dispose();
});
process.on("SIGINT", cancelAllActiveJobs);
process.on("SIGTERM", cancelAllActiveJobs);

void updaterController.checkForUpdate().catch(() => {});
const updateCheckTimer = setInterval(() => {
  if (activeJobs.size === 0 && updaterController.currentState().phase === "idle") {
    void updaterController.checkForUpdate().catch(() => {});
  }
}, UPDATE_CHECK_INTERVAL_MS);
updateCheckTimer.unref?.();
