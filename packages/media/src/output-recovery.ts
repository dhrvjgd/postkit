import type { Stats } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

type FileIdentity = Pick<Stats, "dev" | "ino" | "birthtimeMs">;
type PendingCopy = FileIdentity & { dir: string; pid: number };

export function sameFile(current: Stats, identity: FileIdentity) {
  return (
    current.isFile() &&
    current.dev === identity.dev &&
    current.ino === identity.ino &&
    current.birthtimeMs === identity.birthtimeMs
  );
}

// One record per private copy so independent utility processes never need to
// rewrite a shared list. Record the opened file before writing the first byte.
export async function recordPendingCopy(path: string, { dev, ino, birthtimeMs }: Stats) {
  const records = process.env["POSTKIT_PENDING_OUTPUTS"];
  if (!records) return;
  const record = join(records, basename(path));
  const copy: PendingCopy = {
    dir: dirname(resolve(path)),
    pid: process.pid,
    dev,
    ino,
    birthtimeMs,
  };
  await mkdir(records, { recursive: true });
  await writeFile(record, JSON.stringify(copy), { flag: "wx", mode: 0o600 });
  return record;
}

function writerExited(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0); // Probe only. A worker may still be finishing a save.
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Only inspect registered temporary files. Never scan a user's export folders. */
export async function cleanupAbandonedOutputs(records: string) {
  for (const name of await readdir(records).catch(() => [])) {
    if (!/^\.postkit-output-[a-f0-9-]{36}\.tmp$/.test(name)) continue;
    const record = join(records, name);
    try {
      const copy: PendingCopy = JSON.parse(await readFile(record, "utf8"));
      if (!isAbsolute(copy.dir) || !writerExited(copy.pid)) continue;
      const path = join(copy.dir, name);
      await access(copy.dir); // Leave the record for a disconnected drive.
      const current = await lstat(path).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (current && sameFile(current, copy)) await unlink(path);
      await unlink(record);
    } catch {
      // A missing drive or a damaged record must not block the other recoveries.
    }
  }
}
