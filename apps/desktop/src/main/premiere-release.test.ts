import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PremiereReleases } from "./premiere-release.js";

const ccx = await new Bun.Archive(
  { "manifest.json": '{"version":"1.0.0"}' },
  { format: "zip" },
).bytes();
const asset = {
  name: "PostKit.ccx",
  state: "uploaded",
  size: ccx.length,
  digest: "sha256:" + createHash("sha256").update(ccx).digest("hex"),
  browser_download_url: "https://example.org/untrusted.ccx",
};
const release = (version: string) => ({ tag_name: "premiere-v" + version, assets: [asset] });
const offline = async () => {
  throw new Error("Offline");
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "postkit-ccx-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("checks all release pages and selects the highest stable compatible plugin version", async () => {
  const api = "https://api.github.com/repos/dhrvjgd/postkit/releases?per_page=100&page=";
  const request = mock(async (url: string) => {
    if (url === api + "1")
      return Response.json(
        [
          { ...release("9.0.0"), tag_name: "v9.0.0" },
          { ...release("1.99.0"), tag_name: "whisper-b5907-vulkan" },
          { ...release("1.12.0"), draft: true },
          { ...release("1.11.0"), prerelease: true },
          release("1.16.0-beta"),
          release("2.0.0"),
          release("1.9.0"),
        ],
        { headers: { Link: `<${api}2>; rel="next"` } },
      );
    return Response.json([release("1.10.0"), release("1.1.0")]);
  });
  const client = new PremiereReleases(dir, request);
  const checks = await Promise.all([client.check(), client.check()]);
  expect(checks.map((check) => check.version)).toEqual(["1.10.0", "1.10.0"]);
  await client.check();
  expect(request.mock.calls.map(([url]) => url)).toEqual([api + "1", api + "2"]);
  await client.check(true);
  expect(request).toHaveBeenCalledTimes(4);
});

test("ignores absent, incomplete, oversized or unverifiable installers", async () => {
  const client = new PremiereReleases(dir, async () =>
    Response.json([
      { tag_name: "premiere-v1.3.0" },
      {
        ...release("1.2.0"),
        assets: [
          { ...asset, name: "PostKit.exe" },
          { ...asset, state: "starter" },
          { ...asset, size: 100_000_000 },
          { ...asset, digest: null },
        ],
      },
    ]),
  );
  expect((await client.check()).version).toBeNull();
  await expect(client.prepare("1.2.0")).rejects.toThrow();
});

test("only downloads the checked tag and never downgrades a newer installed plugin", async () => {
  const urls: string[] = [];
  const client = new PremiereReleases(dir, async (url) => {
    urls.push(url);
    return url.endsWith(".ccx") ? new Response(ccx) : Response.json([release("1.0.0")]);
  });
  await client.check();
  await expect(client.prepare("1.0.1")).rejects.toThrow();
  await expect(client.prepare("1.0.0", "1.0.1")).rejects.toThrow();
  const path = await client.prepare("1.0.0");
  expect(await readFile(path)).toEqual(Buffer.from(ccx));
  expect(await client.prepare("1.0.0", "1.0.0")).toBe(path);
  expect(urls).toHaveLength(2);
  expect(urls[1]).toBe(
    "https://github.com/dhrvjgd/postkit/releases/download/premiere-v1.0.0/PostKit.ccx",
  );
});

test("rejects a modified download without leaving an installer in the cache", async () => {
  const modified = new Uint8Array(ccx);
  modified[modified.length - 1] ^= 1;
  const client = new PremiereReleases(dir, async (url) =>
    url.endsWith(".ccx") ? new Response(modified) : Response.json([release("1.0.0")]),
  );
  await client.check();
  await expect(client.prepare("1.0.0")).rejects.toThrow(/verification/i);
  expect(await readdir(dir)).toEqual([]);
});

test("rechecks cached bytes offline, including changes between discovery and install", async () => {
  const online = new PremiereReleases(dir, async (url) =>
    url.endsWith(".ccx") ? new Response(ccx) : Response.json([release("1.0.0")]),
  );
  await online.check();
  const path = await online.prepare("1.0.0");
  const restarted = new PremiereReleases(dir, offline);
  expect(await restarted.check()).toMatchObject({ version: "1.0.0", cached: true });
  expect(await restarted.prepare("1.0.0")).toBe(path);
  await writeFile(path, "corrupt");
  await expect(restarted.prepare("1.0.0")).rejects.toThrow();
  expect((await new PremiereReleases(dir, offline).check()).version).toBeNull();
});
