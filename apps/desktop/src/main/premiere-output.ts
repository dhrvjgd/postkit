import { stat, writeFile } from "node:fs/promises";
import { isAbsolute, parse, resolve } from "node:path";

import { formatSrt } from "@postkit/media";
import type { PremiereOutput, TranscribeResult } from "@postkit/media/rpc";

export async function checkMediaFile(path: string): Promise<void> {
  if (
    typeof path !== "string" ||
    !isAbsolute(path) ||
    path.includes("\0") ||
    (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(path)) ||
    !(await stat(path).catch(() => null))?.isFile()
  ) {
    throw new Error(
      "A media file is missing or isn't on a local drive. Check the file in PostKit.",
    );
  }
}

// Premiere needs a caption asset even when the user only exported text or JSON.
// Keep the sidecar next to the exported transcript so it survives PostKit restarts.
async function createCaptionFile(
  output: Pick<TranscribeResult, "outputPaths" | "segments">,
): Promise<string> {
  const transcript = Object.values(output.outputPaths).find(Boolean);
  if (!transcript || !output.segments.length) throw new Error("No timed captions to import.");
  if (
    typeof transcript !== "string" ||
    !isAbsolute(transcript) ||
    transcript.includes("\0") ||
    (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(transcript))
  ) {
    throw new Error("The transcript path isn't a valid local file path.");
  }
  const { dir, name } = parse(resolve(transcript));
  const srt = formatSrt(output.segments);
  for (let index = 1; index <= 100; index++) {
    const path = resolve(dir, `${name}.postkit${index === 1 ? "" : `-${index}`}.srt`);
    try {
      await writeFile(path, srt, { flag: "wx" });
      return path;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new Error("Could not find an unused filename for Premiere captions.");
}

export async function premiereFiles(output: PremiereOutput): Promise<string[]> {
  let paths: Array<string | null | undefined>;
  if ("outputPaths" in output) {
    paths = [output.outputPaths.srt ?? (await createCaptionFile(output))];
  } else if ("outputPath" in output) {
    paths = [output.outputPath];
  } else {
    paths = [
      ...Object.values(output.stemPaths ?? {}),
      output.vocalsPath,
      output.instrumentalPath,
      output.remuxedVideoPath,
    ];
  }
  const files = [...new Set(paths.filter((p): p is string => Boolean(p)).map((p) => resolve(p)))];
  if (!files.length) throw new Error("No files to import.");
  await Promise.all(files.map(checkMediaFile));
  return files;
}
