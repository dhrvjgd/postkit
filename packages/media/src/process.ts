import { type ChildProcess, spawn, type SpawnOptions } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export interface ProcessHandle {
  readonly child: ChildProcess;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  readonly exited: Promise<number | null>;
  exitCode(): number | null;
  signalCode(): NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): void;
}

export interface SpawnProcessOptions {
  readonly stdout?: "pipe" | "ignore";
  readonly stderr?: "pipe" | "ignore";
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ProcessResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

const DEFAULT_MAX_STREAM_BYTES = 4 * 1024 * 1024;

/**
 * Resolves an executable name against `PATH` (including `PATHEXT` on Windows).
 */
export function which(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;

  const hasPathSeparator =
    isAbsolute(trimmed) ||
    trimmed.includes("/") ||
    (process.platform === "win32" && trimmed.includes("\\"));

  const candidates: string[] = [];

  if (hasPathSeparator) {
    candidates.push(trimmed);
  } else {
    const pathDirs = (process.env["PATH"] ?? "").split(delimiter).filter(Boolean);
    const extensions =
      process.platform === "win32"
        ? (process.env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM")
            .split(";")
            .map((ext) => ext.trim())
            .filter(Boolean)
        : [""];

    for (const dir of pathDirs) {
      for (const ext of extensions) {
        const candidate = join(dir, ext ? `${trimmed}${ext}` : trimmed);
        candidates.push(candidate);
      }
      if (process.platform === "win32") {
        candidates.push(join(dir, trimmed));
      }
    }
  }

  for (const candidate of candidates) {
    try {
      const stats = statSync(candidate);
      if (!stats.isFile()) continue;
      if (process.platform !== "win32") {
        accessSync(candidate, constants.X_OK);
      }
      return candidate;
    } catch {
      // Not an executable at this location; keep searching.
    }
  }

  return null;
}

function terminateProcessTree(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (process.platform === "win32") {
    if (pid) {
      try {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.once("error", () => {
          try {
            child.kill(signal);
          } catch {
            // Process may already have exited.
          }
        });
        killer.once("close", (code) => {
          if (code !== 0 && child.exitCode === null && child.signalCode === null) {
            try {
              child.kill(signal);
            } catch {
              // Process may already have exited.
            }
          }
        });
        killer.unref();
        return;
      } catch {
        // Fall through to direct child kill.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Process may already have exited.
    }
    return;
  }

  if (pid) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Process group may already have exited or child is not a group leader.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process may already have exited.
  }
}

export function killProcess(child: ChildProcess): void {
  terminateProcessTree(child, "SIGKILL");
}

export function spawnProcess(
  command: string,
  args: readonly string[],
  options: SpawnProcessOptions = {},
): ProcessHandle {
  options.signal?.throwIfAborted();
  const spawnOptions: SpawnOptions = {
    stdio: ["ignore", options.stdout ?? "pipe", options.stderr ?? "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
    ...(options.env ? { env: options.env } : {}),
  };

  const child = spawn(command, [...args], spawnOptions);

  let settled = false;
  let exitSignal: NodeJS.Signals | null = null;
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      exitSignal = signal;
      resolve(code ?? (signal ? 1 : 0));
    });
  });

  // Avoid unhandled rejection warnings when a caller only observes the failure later.
  void exited.catch(() => {});

  const kill = (signal?: NodeJS.Signals) => {
    terminateProcessTree(child, signal ?? "SIGKILL");
  };

  if (options.signal) {
    const signal = options.signal;
    const onAbort = () => kill("SIGKILL");
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
      void exited.finally(() => signal.removeEventListener("abort", onAbort)).catch(() => {});
    }
  }

  if (
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
  ) {
    const timer = setTimeout(() => kill("SIGKILL"), options.timeoutMs);
    timer.unref?.();
    void exited.finally(() => clearTimeout(timer)).catch(() => {});
  }

  return {
    child,
    stdout: child.stdout,
    stderr: child.stderr,
    exited,
    exitCode: () => child.exitCode,
    signalCode: () => child.signalCode ?? exitSignal,
    kill,
  };
}

export function readStreamToString(
  stream: NodeJS.ReadableStream | null,
  maxBytes = DEFAULT_MAX_STREAM_BYTES,
): Promise<string> {
  if (!stream) return Promise.resolve("");
  const cap =
    Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_MAX_STREAM_BYTES;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let head = 0;
    let totalBytes = 0;
    let truncated = false;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      const combined = Buffer.concat(head > 0 ? chunks.slice(head) : chunks);
      let start = 0;
      if (truncated) {
        // Skip any partial UTF-8 continuation bytes left at the cut point.
        while (start < combined.length && (combined[start]! & 0xc0) === 0x80) {
          start++;
        }
      }
      resolve(combined.toString("utf8", start));
    };
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (buf.length === 0) return;
      if (buf.length >= cap) {
        chunks.length = 0;
        head = 0;
        chunks.push(buf.subarray(buf.length - cap));
        totalBytes = cap;
        truncated = true;
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
      while (totalBytes > cap && head < chunks.length) {
        const first = chunks[head]!;
        const overflow = totalBytes - cap;
        if (overflow >= first.length) {
          totalBytes -= first.length;
          head++;
        } else {
          chunks[head] = first.subarray(overflow);
          totalBytes -= overflow;
        }
        truncated = true;
      }
      if (head > 32 && head * 2 >= chunks.length) {
        chunks.splice(0, head);
        head = 0;
      }
    });
    stream.once("end", finish);
    stream.once("close", finish);
    stream.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

export async function runProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly captureStdout?: boolean;
    readonly captureStderr?: boolean;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ProcessResult> {
  const proc = spawnProcess(command, args, {
    stdout: options.captureStdout === false ? "ignore" : "pipe",
    stderr: options.captureStderr === false ? "ignore" : "pipe",
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    env: options.env,
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    readStreamToString(proc.stdout),
    readStreamToString(proc.stderr),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode, signal: proc.signalCode() };
}

export async function runProcessExitCode(
  command: string,
  args: readonly string[],
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
): Promise<number | null> {
  const proc = spawnProcess(command, args, {
    stdout: "ignore",
    stderr: "ignore",
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
  return proc.exited;
}
