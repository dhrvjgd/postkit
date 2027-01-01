import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { FUSEALIGN_REPO_URL } from "./align.js";
import { runProcess } from "./process.js";

const FUSEALIGN_COMMIT = "3f11097be1323b0432020c754d148212dd9ed2d7";

// Packaged builds and the in-app fallback must compile the same supported revision.
export async function prepareFuseAlignSource(dir: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await mkdir(dir, { recursive: true });
  for (const args of [
    ["init"],
    ["remote", "add", "origin", FUSEALIGN_REPO_URL],
    ["fetch", "--depth", "1", "origin", FUSEALIGN_COMMIT],
    ["checkout", "--detach", "FETCH_HEAD"],
    ["submodule", "update", "--init", "--recursive", "--depth", "1"],
  ]) {
    const result = await runProcess("git", ["-C", dir, ...args], { signal });
    signal?.throwIfAborted();
    if (result.exitCode !== 0) {
      throw new Error(
        result.stderr.trim().split(/\r?\n/).slice(-4).join("\n") ||
          `git ${args[0]} failed while preparing FuseAlign`,
      );
    }
  }

  // Upstream vad.cpp and resample.cpp include Linux-only <sched.h> for sched_getaffinity().
  // Guard both with __linux__ so Windows (MSVC) and macOS fall back to hardware_concurrency().
  for (const rel of ["ggml/src/vad.cpp", "ggml/src/resample.cpp"]) {
    const filePath = join(dir, rel);
    const src = await readFile(filePath, "utf8");
    const patched = src
      .replace("#include <sched.h>", "#if defined(__linux__)\n#include <sched.h>\n#endif")
      .replace(
        /cpu_set_t set;\s*\n\s*int n = 0;\s*\n\s*if \(sched_getaffinity\(0, sizeof\(set\), &set\) == 0\) \{\s*\n\s*n = CPU_COUNT\(&set\);\s*\n\s*\}/,
        "int n = 0;\n#if defined(__linux__)\n    cpu_set_t set;\n    if (sched_getaffinity(0, sizeof(set), &set) == 0) {\n        n = CPU_COUNT(&set);\n    }\n#endif",
      );
    if (patched !== src) {
      await writeFile(filePath, patched, "utf8");
    }
  }
}
