import { constants } from "node:fs";
import { copyFile, link } from "node:fs/promises";
import { join, parse } from "node:path";

/** Publish a finished file without overwriting another job or a pre-existing file.
 * The caller retains ownership of the temporary file and removes it on cleanup. */
export async function publishOutput(source: string, output: string, signal?: AbortSignal) {
  const { dir, name, ext } = parse(output);
  let copy = false;
  for (let index = 1; ; index++) {
    signal?.throwIfAborted();
    const path = index === 1 ? output : join(dir, `${name} (${index})${ext}`);
    try {
      // A hard link publishes atomically without copying a potentially large render.
      // External drives may be on a different volume or lack hard-link support.
      if (!copy) {
        try {
          await link(source, path);
          return path;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "EEXIST") continue;
          if (!["EXDEV", "EPERM", "ENOTSUP", "ENOSYS", "EMLINK"].includes(code ?? "")) throw error;
          copy = true;
        }
      }
      await copyFile(source, path, constants.COPYFILE_EXCL);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}
