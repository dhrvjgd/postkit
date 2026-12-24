import { type ChildProcess, spawn, type SpawnOptions } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export interface ProcessHandle {
  readonly child: ChildProcess;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  readonly exited: Promise<number | null>;
  exitCode(): number | null;
  kill(signal?: NodeJS.Signals): void;
}

export interface SpawnProcessOptions {
  readonly stdout?: "pipe" | "ignore";
  readonly stderr?: "pipe" | "ignore";
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ProcessResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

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

export function killProcess(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    child.kill();
  } else {
    child.kill("SIGKILL");
  }
}

export function spawnProcess(
  command: string,
  args: readonly string[],
  options: SpawnProcessOptions = {},
): ProcessHandle {
  const spawnOptions: SpawnOptions = {
    stdio: ["ignore", options.stdout ?? "pipe", options.stderr ?? "pipe"],
    windowsHide: true,
    ...(options.env ? { env: options.env } : {}),
  };

  const child = spawn(command, [...args], spawnOptions);

  let settled = false;
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      resolve(code ?? (signal ? 1 : 0));
    });
  });

  // Avoid unhandled rejection warnings when a caller only observes the failure later.
  void exited.catch(() => {});

  const kill = (signal?: NodeJS.Signals) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === "win32") {
      child.kill(signal);
    } else {
      child.kill(signal ?? "SIGKILL");
    }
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

  return {
    child,
    stdout: child.stdout,
    stderr: child.stderr,
    exited,
    exitCode: () => child.exitCode,
    kill,
  };
}

export function readStreamToString(stream: NodeJS.ReadableStream | null): Promise<string> {
  if (!stream) return Promise.resolve("");
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    stream.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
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
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ProcessResult> {
  const proc = spawnProcess(command, args, {
    stdout: options.captureStdout === false ? "ignore" : "pipe",
    stderr: options.captureStderr === false ? "ignore" : "pipe",
    signal: options.signal,
    env: options.env,
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    readStreamToString(proc.stdout),
    readStreamToString(proc.stderr),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

export async function runProcessExitCode(
  command: string,
  args: readonly string[],
  options: { readonly signal?: AbortSignal } = {},
): Promise<number | null> {
  const proc = spawnProcess(command, args, {
    stdout: "ignore",
    stderr: "ignore",
    signal: options.signal,
  });
  return proc.exited;
}
