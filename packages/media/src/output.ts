import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, open, rename, rm } from "node:fs/promises";
import { join, parse } from "node:path";

const unsupportedLink = (error: unknown) =>
  ["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"].includes(
    (error as NodeJS.ErrnoException).code ?? "",
  );

/** Publish a finished file without overwriting another job or a pre-existing file.
 * The caller retains ownership of the temporary file and removes it on cleanup. */
export interface PublishedOutput {
  path: string;
  identity: Awaited<ReturnType<typeof lstat>>;
}

export async function publishOutput(
  source: string,
  output: string,
  signal?: AbortSignal,
  onPublished?: (output: PublishedOutput) => void,
) {
  const { dir, name, ext } = parse(output);
  let staged: string | undefined;
  let linksUnavailable = false;
  try {
    for (let index = 1; ; index++) {
      signal?.throwIfAborted();
      const path = index === 1 ? output : join(dir, `${name} (${index})${ext}`);
      try {
        if (!linksUnavailable) {
          try {
            const identity = onPublished ? await lstat(staged ?? source) : undefined;
            await link(staged ?? source, path);
            if (identity) onPublished?.({ path, identity });
            return path;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
            if (!unsupportedLink(error)) throw error;
            if (staged) linksUnavailable = true;
          }
        }

        // Copy once to a private name on the destination volume. No public output
        // name contains partial media, even if copying is interrupted or cancelled.
        if (!staged) {
          const temp = join(dir, `.postkit-output-${randomUUID()}.tmp`);
          try {
            await copyFile(source, temp, constants.COPYFILE_EXCL);
            staged = temp;
          } catch (error) {
            // EEXIST means the temp belongs to someone else.
            if ((error as NodeJS.ErrnoException).code !== "EEXIST")
              await rm(temp, { force: true }).catch(() => {});
            throw error;
          }
          signal?.throwIfAborted();
          index--; // Try the same final name using the now-local staged file.
          continue;
        }

        // Some destination filesystems (e.g. exFAT) support rename but not links.
        // Reserve the name exclusively, then replace only our own empty reservation
        // with the complete staged file. Unlike copying to the final name, a crash
        // here can leave an empty reservation but never partially written media.
        const handle = await open(path, "wx");
        let identity: Awaited<ReturnType<typeof handle.stat>> | undefined;
        const stillOurs = async () => {
          const current = await lstat(path).catch(() => null);
          return Boolean(
            identity &&
            current?.isFile() &&
            current.size === 0 &&
            current.dev === identity.dev &&
            current.ino === identity.ino &&
            current.birthtimeMs === identity.birthtimeMs,
          );
        };
        try {
          identity = await handle.stat();
          await handle.close();
          signal?.throwIfAborted();
          if (!(await stillOurs())) throw new Error("The reserved output path changed.");
          const publishedIdentity = onPublished ? await lstat(staged) : undefined;
          signal?.throwIfAborted();
          await rename(staged, path);
          staged = undefined;
          if (publishedIdentity) onPublished?.({ path, identity: publishedIdentity });
          return path;
        } catch (error) {
          await handle.close().catch(() => {});
          if (await stillOurs()) await rm(path, { force: true }).catch(() => {});
          throw error;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  } finally {
    if (staged) await rm(staged, { force: true }).catch(() => {});
  }
}

/** Roll back only files we published and which still have the recorded file identity. */
export async function rollbackPublishedOutputs(published: readonly PublishedOutput[]) {
  await Promise.all(
    published.map(async ({ path, identity }) => {
      const current = await lstat(path).catch(() => null);
      if (
        current?.isFile() &&
        current.dev === identity.dev &&
        current.ino === identity.ino &&
        current.birthtimeMs === identity.birthtimeMs &&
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
