import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import type { PremiereReleaseInfo } from "@postkit/media/rpc";

const REPOSITORY = "dhrvjgd/postkit";
const TAG_PREFIX = "premiere-v";
const PLUGIN_MAJOR = 1; // Breaking changes to the local bridge require a new major.
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PAGES = 10;
const CHECK_INTERVAL = 15 * 60 * 1000;
const headers = { "User-Agent": "PostKit-Premiere-Installer" };

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
type Installer = { version: string; sha256: string; size?: number };

export function isPluginVersion(value: unknown): value is string {
  return typeof value === "string" && /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(value);
}

function compatible(version: string) {
  return isPluginVersion(version) && version.startsWith(`${PLUGIN_MAJOR}.`);
}

function newestFirst(a: Installer, b: Installer) {
  return b.version.localeCompare(a.version, "en", { numeric: true });
}

// The repository's /releases/latest feed belongs exclusively to the desktop app.
async function latestInstaller(request: Fetcher): Promise<Installer | undefined> {
  const installers: Installer[] = [];
  const signal = AbortSignal.timeout(12000);
  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = await request(
      `https://api.github.com/repos/${REPOSITORY}/releases?per_page=100&page=${page}`,
      { headers: { ...headers, Accept: "application/vnd.github+json" }, signal },
    );
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
    const releases = await response.json();
    if (!Array.isArray(releases)) throw new Error("Invalid GitHub release list.");
    for (const release of releases) {
      if (release?.draft || release?.prerelease || typeof release?.tag_name !== "string") continue;
      if (!release.tag_name.startsWith(TAG_PREFIX) || !Array.isArray(release.assets)) continue;
      const version = release.tag_name.slice(TAG_PREFIX.length);
      if (!compatible(version)) continue;
      for (const asset of release.assets) {
        if (asset?.name !== "PostKit.ccx" || asset.state !== "uploaded") continue;
        if (!Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_BYTES)
          continue;
        const digest = /^sha256:([a-f0-9]{64})$/.exec(asset.digest);
        if (digest) installers.push({ version, sha256: digest[1]!, size: asset.size });
      }
    }
    if (!response.headers.get("link")?.includes('rel="next"')) break;
  }
  return installers.sort(newestFirst)[0];
}

function verified(bytes: Buffer, installer: Installer) {
  return (
    bytes.subarray(0, 4).equals(Buffer.from("PK\x03\x04")) &&
    (installer.size === undefined || installer.size === bytes.length) &&
    createHash("sha256").update(bytes).digest("hex") === installer.sha256
  );
}

async function download(request: Fetcher, installer: Installer) {
  // Derive the URL from our validated tag. No arbitrary URLs cross the IPC boundary.
  const url = `https://github.com/${REPOSITORY}/releases/download/${TAG_PREFIX}${installer.version}/PostKit.ccx`;
  const response = await request(url, { headers, signal: AbortSignal.timeout(30000) });
  if (!response.ok || !response.body) throw new Error(`Download failed (HTTP ${response.status}).`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > (installer.size ?? MAX_BYTES)) throw new Error("Unexpected installer size.");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (!verified(bytes, installer))
    throw new Error("Plugin verification failed. Check for updates and retry.");
  return bytes;
}

export class PremiereReleases {
  private selected?: Installer;
  private nextCheck = 0;
  private checking?: Promise<PremiereReleaseInfo>;

  constructor(
    private readonly directory: string,
    private readonly request: Fetcher = fetch,
  ) {}

  private path({ version, sha256 }: Installer) {
    return join(this.directory, `PostKit-${version}-${sha256}.ccx`);
  }

  private async isCached(installer: Installer) {
    try {
      const path = this.path(installer);
      const info = await lstat(path);
      return info.isFile() && info.size <= MAX_BYTES && verified(await readFile(path), installer);
    } catch {
      return false;
    }
  }

  private async offlineInstaller() {
    const files = await readdir(this.directory).catch(() => []);
    const candidates: Installer[] = [];
    for (const name of files) {
      const match = /^PostKit-([\d.]+)-([a-f0-9]{64})\.ccx$/.exec(name);
      if (match && compatible(match[1]!))
        candidates.push({ version: match[1]!, sha256: match[2]! });
    }
    for (const installer of candidates.sort(newestFirst)) {
      if (await this.isCached(installer)) return installer;
    }
    return undefined;
  }

  check(force = false): Promise<PremiereReleaseInfo> {
    if (this.checking) return this.checking;
    if (!force && this.selected && Date.now() < this.nextCheck) {
      return Promise.resolve({ version: this.selected.version });
    }
    this.checking = this.lookup().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  private async lookup(): Promise<PremiereReleaseInfo> {
    try {
      this.selected = await latestInstaller(this.request);
      if (!this.selected)
        return {
          version: null,
          error: "No compatible Premiere Pro plugin is available yet.",
        };
      this.nextCheck = Date.now() + CHECK_INTERVAL;
      return { version: this.selected.version };
    } catch {
      this.nextCheck = 0;
      this.selected = await this.offlineInstaller();
      return {
        version: this.selected?.version ?? null,
        cached: Boolean(this.selected),
        error: "Couldn’t check for plugin updates. Try again later.",
      };
    }
  }

  private async pruneCache(keepPath: string) {
    const keepName = basename(keepPath);
    const files = await readdir(this.directory).catch(() => []);
    await Promise.all(
      files
        .filter((name) => name !== keepName && /^PostKit-[\d.]+-[a-f0-9]{64}\.ccx$/.test(name))
        .map((name) => rm(join(this.directory, name), { force: true }).catch(() => {})),
    );
  }

  async prepare(version: string, installedVersion?: string): Promise<string> {
    const installer = this.selected;
    if (!installer || installer.version !== version)
      throw new Error("Check for plugin updates first.");
    if (installedVersion && version.localeCompare(installedVersion, "en", { numeric: true }) < 0) {
      throw new Error("Premiere Pro already has a newer plugin.");
    }

    const path = this.path(installer);
    if (await this.isCached(installer)) {
      await this.pruneCache(path);
      return path;
    }
    if (!installer.size)
      throw new Error("The cached installer is unavailable. Check your connection and try again.");
    const bytes = await download(this.request, installer);
    await mkdir(this.directory, { recursive: true });
    const temporary = join(this.directory, `${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
    await this.pruneCache(path);
    return path;
  }
}
