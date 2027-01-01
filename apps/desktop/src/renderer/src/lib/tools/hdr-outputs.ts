import type { BatchItemInput } from "@postkit/media/rpc";

// On retry a sibling with the same basename may have finished in a previous job.
// Reserve its actual path, including any suffix allocated during that job.
export function planConversionOutputs(
  pending: BatchItemInput[],
  completedPaths: string[],
  pathKey: (path: string) => string,
): BatchItemInput[] {
  const used = new Set(completedPaths.map(pathKey));
  return pending.map((item) => {
    let path = item.outputPath;
    if (used.has(pathKey(path))) {
      const dot = path.lastIndexOf(".");
      const slash = path.replace(/\\/g, "/").lastIndexOf("/");
      const stem = dot > slash ? path.slice(0, dot) : path;
      const ext = dot > slash ? path.slice(dot) : `.${item.format}`;
      let index = 2;
      do {
        path = `${stem}_${index++}${ext}`;
      } while (used.has(pathKey(path)));
    }
    used.add(pathKey(path));
    return { ...item, outputPath: path };
  });
}
