import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { FUSEALIGN_REPO_URL } from "../packages/media/src/align.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

function electronBuilderOs(): string {
  if (process.platform === "win32") return "win";
  if (process.platform === "darwin") return "mac";
  return "linux";
}

function binaryName(): string {
  return process.platform === "win32" ? "fusealign-cli.exe" : "fusealign-cli";
}

async function findFileRecursive(dir: string, target: string): Promise<string | null> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isFile() && entry.name === target) return fullPath;
    if (entry.isDirectory()) {
      const nested = await findFileRecursive(fullPath, target);
      if (nested) return nested;
    }
  }
  return null;
}

async function run(cmd: string, args: string[], cwd?: string): Promise<number> {
  console.log(`> ${cmd} ${args.join(" ")}`);
  const proc = Bun.spawn([cmd, ...args], {
    cwd,
    stdout: "inherit",
    stderr: "inherit",
    windowsHide: true,
  });
  return proc.exited;
}

const outDir = join(
  repoRoot,
  "apps",
  "desktop",
  "resources",
  "fusealign",
  `${electronBuilderOs()}-${process.arch}`,
);
const outBin = join(outDir, binaryName());

if (process.argv.includes("--if-missing")) {
  try {
    const info = await stat(outBin);
    if (info.isFile() && info.size > 0) {
      console.log(`fusealign-cli already exists at ${outBin}`);
      process.exit(0);
    }
  } catch {
    // Missing — proceed to build.
  }
}

const tempDir = await mkdtemp(join(tmpdir(), "postkit-fusealign-build-"));
const cloneDir = join(tempDir, "repo");
const buildDir = join(tempDir, "build");

try {
  let code = await run("git", [
    "clone",
    "--depth",
    "1",
    "--recurse-submodules",
    "--shallow-submodules",
    FUSEALIGN_REPO_URL,
    cloneDir,
  ]);
  if (code !== 0) {
    throw new Error(`git clone failed with exit code ${code}`);
  }

  // Upstream vad.cpp and resample.cpp include Linux-only <sched.h> for sched_getaffinity().
  // Guard both with __linux__ so Windows (MSVC) and macOS fall back to hardware_concurrency().
  for (const rel of ["ggml/src/vad.cpp", "ggml/src/resample.cpp"]) {
    const filePath = join(cloneDir, rel);
    const src = await readFile(filePath, "utf8");
    const patched = src
      .replace("#include <sched.h>", "#if defined(__linux__)\n#include <sched.h>\n#endif")
      .replace(
        /cpu_set_t set;\s*\n\s*int n = 0;\s*\n\s*if \(sched_getaffinity\(0, sizeof\(set\), &set\) == 0\) \{\s*\n\s*n = CPU_COUNT\(&set\);\s*\n\s*\}/,
        "int n = 0;\n#if defined(__linux__)\n    cpu_set_t set;\n    if (sched_getaffinity(0, sizeof(set), &set) == 0) {\n        n = CPU_COUNT(&set);\n    }\n#endif",
      );
    if (patched !== src) {
      await writeFile(filePath, patched, "utf8");
      console.log(`Patched ${rel} for cross-platform sched.h compatibility`);
    }
  }

  code = await run("cmake", [
    "-B",
    buildDir,
    "-S",
    join(cloneDir, "ggml"),
    "-DCMAKE_BUILD_TYPE=Release",
    "-DBUILD_SHARED_LIBS=OFF",
  ]);
  if (code !== 0) {
    throw new Error(`cmake configure failed with exit code ${code}`);
  }

  const jobs = String(Math.max(1, Math.min(8, cpus().length)));
  code = await run("cmake", [
    "--build",
    buildDir,
    "--config",
    "Release",
    "--target",
    "fusealign-cli",
    "-j",
    jobs,
  ]);
  if (code !== 0) {
    throw new Error(`cmake build failed with exit code ${code}`);
  }

  const built = await findFileRecursive(buildDir, binaryName());
  if (!built) {
    throw new Error(`Could not locate built ${binaryName()} inside ${buildDir}`);
  }

  await mkdir(outDir, { recursive: true });
  await cp(built, outBin);
  if (process.platform !== "win32") {
    await chmod(outBin, 0o755);
  }

  code = await run(outBin, ["--help"]);
  if (code !== 0) {
    throw new Error(`${outBin} --help exited with code ${code}`);
  }

  const info = await stat(outBin);
  console.log(`Built ${outBin} (${(info.size / (1024 * 1024)).toFixed(2)} MiB)`);
} finally {
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}
