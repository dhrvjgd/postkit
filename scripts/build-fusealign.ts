import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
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

function isGgmlLibraryFile(name: string): boolean {
  if (process.platform === "win32") {
    return /^ggml.*\.dll$/i.test(name);
  }
  if (process.platform === "darwin") {
    return /^libggml.*\.(dylib(\..*)?|so(\..*)?)$/.test(name);
  }
  return /^libggml.*\.so(\..*)?$/.test(name);
}

async function collectMatchingFilesRecursive(
  dir: string,
  predicate: (name: string) => boolean,
  out = new Map<string, string>(),
): Promise<Map<string, string>> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if ((entry.isFile() || entry.isSymbolicLink()) && predicate(entry.name)) {
      if (!out.has(entry.name)) {
        out.set(entry.name, fullPath);
      }
    } else if (entry.isDirectory()) {
      await collectMatchingFilesRecursive(fullPath, predicate, out);
    }
  }
  return out;
}

async function copyEntryPreservingSymlink(src: string, dest: string): Promise<void> {
  const info = await lstat(src);
  if (info.isSymbolicLink()) {
    const target = await readlink(src);
    await symlink(target, dest);
  } else {
    await cp(src, dest);
  }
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

  // ggml's GGML_CPU_ALL_VARIANTS supports x86, Linux ARM, and macOS ARM, but not Windows ARM.
  const useDynamicCpuVariants = !(process.platform === "win32" && process.arch === "arm64");

  if (useDynamicCpuVariants) {
    // Enable runtime backend loading and use the generic backend thread-setter proc so
    // fusealign-cli does not link directly against a single static ggml-cpu variant.
    const modelPath = join(cloneDir, "ggml/src/model.cpp");
    const modelSrc = (await readFile(modelPath, "utf8")).replace(/\r\n/g, "\n");
    const initTarget =
      "void Model::Impl::init_backend(const BackendOptions & options) {\n    const std::string & device = options.device;";
    const isCpuTarget = "    if (ggml_backend_is_cpu(backend)) {";
    const threadsTarget = "        ggml_backend_cpu_set_n_threads(backend, threads);";
    if (
      !modelSrc.includes(initTarget) ||
      !modelSrc.includes(isCpuTarget) ||
      !modelSrc.includes(threadsTarget)
    ) {
      throw new Error("Could not patch ggml/src/model.cpp for dynamic ggml backend loading");
    }
    const patchedModel = modelSrc
      .replace(initTarget, `${initTarget}\n    ggml_backend_load_all();`)
      .replace(isCpuTarget, "    if (ggml_backend_dev_type(dev) == GGML_BACKEND_DEVICE_TYPE_CPU) {")
      .replace(
        threadsTarget,
        `        if (ggml_backend_reg_t reg = ggml_backend_dev_backend_reg(dev)) {
            if (auto set_n_threads = (ggml_backend_set_n_threads_t) ggml_backend_reg_get_proc_address(
                    reg, "ggml_backend_set_n_threads")) {
                set_n_threads(backend, threads);
            }
        }`,
      );
    await writeFile(modelPath, patchedModel, "utf8");
    console.log("Patched ggml/src/model.cpp for dynamic ggml CPU backend dispatch");

    // Older Linux ARM64 compilers (e.g. GCC 13 on Ubuntu 24.04) reject +sme; guard the
    // armv9.2 SME variants so GGML_CPU_ALL_VARIANTS builds cleanly across compiler versions.
    if (process.platform === "linux" && process.arch === "arm64") {
      const ggmlSrcCmakePath = join(cloneDir, "ggml/ggml/src/CMakeLists.txt");
      const cmakeSrc = (await readFile(ggmlSrcCmakePath, "utf8")).replace(/\r\n/g, "\n");
      const smeTarget = [
        "            ggml_add_cpu_backend_variant(armv9.2_1    DOTPROD FP16_VECTOR_ARITHMETIC SVE MATMUL_INT8 SME)",
        "            ggml_add_cpu_backend_variant(armv9.2_2    DOTPROD FP16_VECTOR_ARITHMETIC SVE MATMUL_INT8 SVE2 SME)",
      ].join("\n");
      if (!cmakeSrc.includes(smeTarget)) {
        throw new Error("Could not patch ggml/ggml/src/CMakeLists.txt to guard ARM SME variants");
      }
      const smeReplacement = [
        "            include(CheckCXXCompilerFlag)",
        '            check_cxx_compiler_flag("-march=armv9.2-a+dotprod+fp16+sve+i8mm+sve2+sme" GGML_CXX_SUPPORTS_ARMV9_2_SME)',
        "            if (GGML_CXX_SUPPORTS_ARMV9_2_SME)",
        "                ggml_add_cpu_backend_variant(armv9.2_1    DOTPROD FP16_VECTOR_ARITHMETIC SVE MATMUL_INT8 SME)",
        "                ggml_add_cpu_backend_variant(armv9.2_2    DOTPROD FP16_VECTOR_ARITHMETIC SVE MATMUL_INT8 SVE2 SME)",
        "            else()",
        '                message(STATUS "Skipping armv9.2 SME variants: compiler does not support +sme")',
        "            endif()",
      ].join("\n");
      await writeFile(ggmlSrcCmakePath, cmakeSrc.replace(smeTarget, smeReplacement), "utf8");
      console.log("Patched ggml/ggml/src/CMakeLists.txt to guard ARM SME variants");
    }
  }

  const cmakeArgs = ["-B", buildDir, "-S", join(cloneDir, "ggml"), "-DCMAKE_BUILD_TYPE=Release"];
  if (useDynamicCpuVariants) {
    cmakeArgs.push(
      "-DGGML_NATIVE=OFF",
      "-DBUILD_SHARED_LIBS=ON",
      "-DGGML_BACKEND_DL=ON",
      "-DGGML_CPU_ALL_VARIANTS=ON",
    );
    if (process.platform === "linux") {
      cmakeArgs.push("-DCMAKE_BUILD_RPATH=$ORIGIN", "-DCMAKE_INSTALL_RPATH=$ORIGIN");
    } else if (process.platform === "darwin") {
      cmakeArgs.push("-DCMAKE_BUILD_RPATH=@loader_path", "-DCMAKE_INSTALL_RPATH=@loader_path");
    }
  } else {
    // MSVC on ARM requires GGML_NATIVE=ON (ggml/src/ggml-cpu/CMakeLists.txt).
    cmakeArgs.push("-DGGML_NATIVE=ON", "-DBUILD_SHARED_LIBS=OFF");
  }

  code = await run("cmake", cmakeArgs);
  if (code !== 0) {
    throw new Error(`cmake configure failed with exit code ${code}`);
  }

  const jobs = String(Math.max(1, Math.min(8, cpus().length)));
  // With GGML_BACKEND_DL=ON, ggml-cpu-* plugins are MODULE targets not linked into fusealign-cli,
  // so build the default target set to ensure every CPU backend variant is compiled.
  const buildArgs = ["--build", buildDir, "--config", "Release", "-j", jobs];
  if (!useDynamicCpuVariants) {
    buildArgs.push("--target", "fusealign-cli");
  }
  code = await run("cmake", buildArgs);
  if (code !== 0) {
    throw new Error(`cmake build failed with exit code ${code}`);
  }

  const built = await findFileRecursive(buildDir, binaryName());
  if (!built) {
    throw new Error(`Could not locate built ${binaryName()} inside ${buildDir}`);
  }

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await cp(built, outBin);
  if (process.platform !== "win32") {
    await chmod(outBin, 0o755);
  }

  let totalBytes = (await stat(outBin)).size;
  if (useDynamicCpuVariants) {
    const libs = await collectMatchingFilesRecursive(buildDir, isGgmlLibraryFile);
    const cpuVariants = [...libs.keys()].filter((name) => /^(lib)?ggml-cpu-/.test(name));
    if (cpuVariants.length === 0) {
      throw new Error(`No ggml-cpu-* backend libraries found inside ${buildDir}`);
    }
    for (const [name, srcPath] of libs) {
      const destPath = join(outDir, name);
      await copyEntryPreservingSymlink(srcPath, destPath);
      const info = await lstat(destPath);
      if (info.isFile()) {
        totalBytes += info.size;
      }
    }
    console.log(
      `Copied ${libs.size} ggml libraries (${cpuVariants.length} CPU backend variants): ${cpuVariants.sort().join(", ")}`,
    );
  }

  code = await run(outBin, ["--help"]);
  if (code !== 0) {
    throw new Error(`${outBin} --help exited with code ${code}`);
  }

  console.log(`Built ${outBin} (${(totalBytes / (1024 * 1024)).toFixed(2)} MiB total)`);
} finally {
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}
