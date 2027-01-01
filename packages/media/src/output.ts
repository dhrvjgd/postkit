import { randomUUID } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import { link, lstat, open, rm } from "node:fs/promises";
import { join, parse, resolve, toNamespacedPath } from "node:path";

import { recordPendingCopy, sameFile } from "./output-recovery.js";
import { runProcess } from "./process.js";

export { cleanupAbandonedOutputs } from "./output-recovery.js";

function unsupportedLink(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code ?? "";
  // On Windows libuv maps ERROR_INVALID_FUNCTION from CreateHardLinkW to EISDIR.
  if (process.platform === "win32" && code === "EISDIR") return true;
  return ["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"].includes(code);
}

export interface PublishedOutput {
  path: string;
  identity: Stats;
}

// Node's rename can overwrite a concurrent save. Only the native no-replace
// operation may move the private copy. Wait for its result even if cancelled.
async function renameExclusive(source: string, path: string) {
  const bin = process.env["POSTKIT_RENAME_DIR"] ?? join(import.meta.dirname, "../out/rename/bin");
  const exe = process.platform === "win32" ? "postkit-rename.exe" : "postkit-rename";
  const { exitCode, stderr } = await runProcess(join(bin, exe), [
    toNamespacedPath(resolve(source)),
    toNamespacedPath(resolve(path)),
  ]);
  switch (exitCode) {
    case 0:
      return;
    case 2:
      throw Object.assign(new Error("Output already exists."), { code: "EEXIST" });
    case 3:
      throw Object.assign(new Error("Exclusive rename unsupported."), { code: "ENOTSUP" });
    default:
      throw new Error(`Could not save ${path}. ${stderr.trim() || "Rename failed."}`);
  }
}

// Write through the open handle, even if the path is replaced during copying.
async function copyExclusive(
  source: string,
  path: string,
  signal?: AbortSignal,
  onOpen?: (identity: Stats) => Promise<void>,
) {
  const handle = await open(path, "wx", (await lstat(source)).mode & 0o777);
  let written: Stats | undefined;
  try {
    try {
      if (onOpen) await onOpen(await handle.stat());
      signal?.throwIfAborted();
      await handle.writeFile(createReadStream(source, { highWaterMark: 1024 * 1024 }), { signal });
    } finally {
      // Record the file we wrote, even on cancellation. The name may now be someone else's.
      written = await handle.stat().finally(() => handle.close());
    }
    const current = await lstat(path);
    if (!sameFile(current, written) || current.size !== written.size)
      throw new Error("The output file changed while saving.");
    signal?.throwIfAborted();
    return current;
  } catch (error) {
    if (written) await rollbackPublishedOutputs([{ path, identity: written }]);
    throw error;
  }
}

/** Publish a finished file without overwriting another job or a pre-existing file.
 * The caller retains ownership of the temporary file and removes it on cleanup. */
export async function publishOutput(
  source: string,
  output: string,
  signal?: AbortSignal,
  onPublished?: (output: PublishedOutput) => void,
) {
  const { dir, name, ext } = parse(output);
  let index = 1;

  // The operation that creates the name also decides whether it's available.
  // Never check for existence and follow that check with a replacing rename.
  async function save(create: (path: string) => Promise<Stats | undefined>) {
    for (;;) {
      signal?.throwIfAborted();
      const path = index === 1 ? output : join(dir, `${name} (${index})${ext}`);
      let identity;
      try {
        identity = await create(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        index++;
        continue;
      }
      if (identity) {
        if (signal?.aborted) {
          await rollbackPublishedOutputs([{ path, identity }]);
          signal.throwIfAborted();
        }
        onPublished?.({ path, identity });
      }
      return path;
    }
  }

  async function linkFrom(file: string, identity?: Stats) {
    return save(async (path) => {
      await link(file, path);
      return identity;
    });
  }

  signal?.throwIfAborted();
  const original = signal || onPublished ? await lstat(source) : undefined;
  let crossVolume: boolean;
  try {
    return await linkFrom(source, original);
  } catch (error) {
    if (!unsupportedLink(error)) throw error;
    crossVolume = (error as NodeJS.ErrnoException).code === "EXDEV";
  }

  // Keep the original, and reuse one private copy for all name retries.
  const temp = join(dir, `.postkit-output-${randomUUID()}.tmp`);
  let record: string | undefined;
  let recordIdentity: Stats | undefined;
  let staged: Stats | undefined;
  let moved = false;
  try {
    const identity = await copyExclusive(source, temp, signal, async (info) => {
      recordIdentity = info;
      record = await recordPendingCopy(temp, info);
    });
    staged = identity;
    if (crossVolume) {
      // The destination may support local links even when the source is elsewhere.
      try {
        return await linkFrom(temp, identity);
      } catch (error) {
        if (!unsupportedLink(error)) throw error;
      }
    }
    try {
      return await save(async (path) => {
        await renameExclusive(temp, path);
        staged = undefined;
        moved = true;
        return identity;
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOTSUP") throw error;
    }
  } finally {
    if (staged) await rollbackPublishedOutputs([{ path: temp, identity: staged }]);
    if (record) {
      // Retain the record if temp could not be unlinked (e.g. a lock or stat failure)
      // so startup cleanup can finish removing it after this process exits.
      const gone =
        moved ||
        (await lstat(temp).then(
          (current) => !recordIdentity || !sameFile(current, recordIdentity),
          (error) => (error as NodeJS.ErrnoException).code === "ENOENT",
        ));
      if (gone) await rm(record, { force: true }).catch(() => {});
    }
  }

  // Last resort when the drive supports neither links nor exclusive renames.
  return save((path) => copyExclusive(source, path, signal));
}

/** Roll back only files we published and which still have the recorded file identity. */
export async function rollbackPublishedOutputs(published: readonly PublishedOutput[]) {
  await Promise.all(
    published.map(async ({ path, identity }) => {
      const current = await lstat(path).catch(() => null);
      if (
        current &&
        sameFile(current, identity) &&
        current.size === identity.size &&
        current.mtimeMs === identity.mtimeMs
      ) {
        await rm(path, { force: true }).catch(() => {});
      }
    }),
  );
}

/** Publish pre-rendered outputs as one retryable group without overwriting prior files. */
export async function publishOutputGroup(
  outputs: readonly { source: string; output: string }[],
  signal?: AbortSignal,
  receipts: PublishedOutput[] = [],
): Promise<string[]> {
  const published: PublishedOutput[] = [];
  try {
    const paths: string[] = [];
    for (const entry of outputs) {
      signal?.throwIfAborted();
      paths.push(
        await publishOutput(entry.source, entry.output, signal, (receipt) => {
          published.push(receipt);
          receipts.push(receipt);
        }),
      );
    }
    signal?.throwIfAborted();
    return paths;
  } catch (error) {
    await rollbackPublishedOutputs(published);
    throw error;
  }
}
