import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";

import type { PremiereHandoff, PremiereProject, PremiereStatus } from "@postkit/media/rpc";

import { premiereFiles } from "./premiere-output.js";
import { PremiereBridge } from "./premiere.js";

const project = { id: "cut-1", name: "Showreel" };
let dir: string;
let audio: string;
let bridge: PremiereBridge;
let handoffs: PremiereHandoff[];
let statuses: PremiereStatus[];

function createBridge() {
  return new PremiereBridge({
    port: 0,
    configPath: join(dir, "pairing.json"),
    onStatus: (status) => statuses.push(status),
    onHandoff: (handoff) => {
      handoffs.push(handoff);
      bridge.finishHandoff({
        id: handoff.id,
        count: handoff.tool === "vocal-separator" ? 0 : handoff.filePaths.length,
        error: handoff.tool === "vocal-separator" ? "Tool is busy" : undefined,
      });
    },
  });
}

async function post(route: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`http://localhost:${bridge.port}/v1/${route}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bridge.pairingKey}`,
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const data = (await response.json()) as {
    ok?: boolean;
    count?: number;
    error?: string;
    request?: { id: string } | null;
    handoffTools?: string[];
  };
  return { status: response.status, data };
}

async function poll(
  active: PremiereProject | null = project,
  pluginVersion?: unknown,
  supportsTimeline = false,
) {
  const { status, data } = await post("poll", { project: active, pluginVersion, supportsTimeline });
  expect(status).toBe(200);
  return data.request;
}

async function nextRequest(supportsTimeline = false) {
  // The IPC handler checks file existence before publishing the import.
  for (let i = 0; i < 20; i++) {
    const request = await poll(project, undefined, supportsTimeline);
    if (request) return request;
    await Bun.sleep(5);
  }
  throw new Error("Missing import");
}

beforeEach(async () => {
  handoffs = [];
  statuses = [];
  dir = await mkdtemp(join(tmpdir(), "postkit-premiere-"));
  audio = join(dir, "Scene 01.wav");
  await writeFile(audio, "audio");
  bridge = createBridge();
  await bridge.restore();
});

afterEach(async () => {
  bridge.close();
  await rm(dir, { recursive: true, force: true });
});

describe("Premiere Pro connection", () => {
  test("localhost works over both available loopback addresses", async () => {
    await bridge.setEnabled(true);
    const port = bridge.port;
    const addresses = ["127.0.0.1"];
    if (
      Object.values(networkInterfaces())
        .flat()
        .some((entry) => entry?.address === "::1")
    )
      addresses.push("[::1]");
    for (const address of addresses) {
      const response = await fetch(`http://${address}:${port}/v1/poll`, {
        method: "POST",
        headers: {
          Host: `localhost:${port}`,
          Authorization: `Bearer ${bridge.pairingKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ project }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ request: null });
    }
  });

  test("allows the panel's localhost and legacy IPv4 hosts only on the bridge port", async () => {
    await bridge.setEnabled(true);
    const origin = { Origin: "uxp://com.postkit.premiere" };
    for (const host of [
      "localhost",
      "localhost:0",
      `localhost.example.org:${bridge.port}`,
      "127.0.0.1:0",
    ]) {
      expect((await post("poll", { project }, { ...origin, Host: host })).status).toBe(403);
    }
    expect(bridge.status.paired).toBe(false);
    expect((await post("poll", { project }, origin)).status).toBe(200);
    const legacy = { ...origin, Host: `127.0.0.1:${bridge.port}` };
    expect((await post("poll", { project }, legacy)).status).toBe(200);
  });

  test("requires explicit enablement and pairing, persists paired status, and revokes the key", async () => {
    expect(bridge.status.enabled).toBe(false);
    expect(bridge.port).toBe(0);
    await bridge.setEnabled(true);
    const key = bridge.pairingKey;
    expect(key).toMatch(/^[a-f0-9]{32}$/);
    expect((await post("poll", { project }, { Authorization: "Bearer invalid" })).status).toBe(401);
    expect((await post("poll", { project }, { Origin: "https://example.org" })).status).toBe(403);
    expect(bridge.status.paired).toBe(false);
    await poll(null);
    expect(bridge.status).toMatchObject({ connected: true, paired: true, project: null });
    await poll();
    await poll();
    expect(statuses).toHaveLength(2);
    expect(bridge.status.project).toEqual(project);
    expect(JSON.stringify(statuses)).not.toContain(key);
    bridge.close();
    bridge = createBridge();
    await bridge.restore();
    expect(bridge.status).toMatchObject({ connected: false, paired: true, project: null });
    expect(bridge.pairingKey).toBe(key);
    await bridge.setEnabled(false);
    expect(bridge.status.paired).toBe(false);
    expect(bridge.port).toBe(0);
    await bridge.setEnabled(true);
    expect(bridge.pairingKey).not.toBe(key);
    expect((await post("poll", { project }, { Authorization: `Bearer ${key}` })).status).toBe(401);
  });

  test("remembers the latest valid plugin report without repeating status events", async () => {
    await bridge.setEnabled(true);
    await poll(null);
    expect(bridge.status.pluginVersion).toBeUndefined();
    await poll(null, "1.0.0");
    await poll(null, "1.2.3");
    const config = join(dir, "pairing.json");
    const oldTime = new Date("2000-01-01T00:00:00.000Z");
    await utimes(config, oldTime, oldTime);
    await poll(null, "1.2.3");
    await poll(null, "2.0.0-beta");
    await poll(null, 123);
    await poll(null);
    expect((await stat(config)).mtimeMs).toBe(oldTime.getTime());
    expect(statuses.map((s) => s.pluginVersion)).toEqual([undefined, "1.0.0", "1.2.3"]);
    bridge.close();
    bridge = createBridge();
    await bridge.restore();
    expect(bridge.status).toMatchObject({ connected: false, paired: true, pluginVersion: "1.2.3" });
    await bridge.setEnabled(false);
    expect(bridge.status.pluginVersion).toBeUndefined();
  });

  test("advertises Audio Cleanup and queues local Premiere selections in the right tool", async () => {
    await bridge.setEnabled(true);
    const { data } = await post("poll", { project, pluginVersion: "1.2.0" });
    expect(data.handoffTools).toContain("audio-cleanup");
    const input = { project, tool: "audio-cleanup", filePaths: [audio] };
    expect((await post("send", input)).data).toEqual({ ok: true, count: 1 });
    expect(handoffs[0]).toMatchObject(input);
    expect((await post("send", { ...input, tool: "workflows" })).status).toBe(400);
  });

  test("validates selected local files and returns the actual queue result", async () => {
    await bridge.setEnabled(true);
    const input = { project, tool: "transcribe", filePaths: [audio, audio] };
    for (const bad of [
      { project: null },
      { tool: "unknown" },
      { filePaths: [] },
      { filePaths: [dir] },
      { filePaths: ["https://example.org/external.wav"] },
      { filePaths: Array(101).fill(audio) },
      { filePaths: [join(dir, "offline.mp3")] },
    ]) {
      expect((await post("send", { ...input, ...bad })).status).toBe(400);
    }
    expect(handoffs).toHaveLength(0);
    expect((await post("send", input)).data).toEqual({ ok: true, count: 1 });
    expect(handoffs[0]).toMatchObject({ project, tool: "transcribe", filePaths: [audio] });
    expect((await post("send", { ...input, tool: "vocal-separator" })).data).toEqual({
      error: "Tool is busy",
    });
  });

  test("delivers once, waits for acknowledgement, and forwards Premiere errors", async () => {
    await bridge.setEnabled(true);
    await poll();
    const params = {
      projectId: project.id,
      output: { outputPath: audio },
      destination: "current-bin" as const,
    };
    const done = bridge.send(params);
    const request = await nextRequest();
    expect(request).toMatchObject({
      filePaths: [audio],
      projectId: project.id,
      destination: "current-bin",
    });
    expect(await poll()).toBeNull();
    expect((await post("result", { id: request.id })).status).toBe(200);
    await done;
    expect((await post("result", { id: request.id })).status).toBe(404);
    const failed = expect(bridge.send(params)).rejects.toThrow("Import failed");
    const retry = await nextRequest();
    await post("result", { id: retry.id, error: "Import failed" });
    await failed;
  });

  test("a project change or disconnection never reroutes a pending import", async () => {
    await bridge.setEnabled(true);
    const params = {
      projectId: project.id,
      output: { outputPath: audio },
      destination: "root" as const,
    };
    await expect(bridge.send(params)).rejects.toThrow("active Premiere Pro project");
    await poll();
    const changed = expect(bridge.send(params)).rejects.toThrow("project changed");
    expect(await poll({ id: "cut-2", name: project.name })).toBeNull();
    await changed;
    expect(await poll()).toBeNull();
    const disconnected = expect(bridge.send(params)).rejects.toThrow("disconnected");
    await nextRequest();
    await bridge.setEnabled(false);
    await disconnected;
  });

  test("timeline edits only go to panels that support them, even after a reconnect", async () => {
    await bridge.setEnabled(true);
    const params = {
      projectId: project.id,
      output: { outputPath: audio },
      destination: "current-bin" as const,
      timeline: true,
    };
    await poll(project, "1.0.1");
    await expect(bridge.send(params)).rejects.toThrow("Update the plugin");
    await poll(project, "1.1.0", true);
    expect(bridge.status.supportsTimeline).toBe(true);
    const done = bridge.send(params);
    const request = await nextRequest(true);
    expect(request).toMatchObject({
      timeline: true,
      destination: "current-bin",
      filePaths: [audio],
    });
    await post("result", { id: request.id });
    await done;
    const failed = expect(bridge.send(params)).rejects.toThrow("Update the plugin");
    expect(await poll(project, "1.0.1")).toBeNull();
    await failed;
    expect(bridge.status.supportsTimeline).toBe(false);
  });

  test("SRT results always use the selected bin without editing a sequence", async () => {
    await bridge.setEnabled(true);
    await poll();
    const srt = join(dir, "captions.srt");
    await writeFile(srt, "captions");
    const done = bridge.send({
      projectId: project.id,
      output: { outputPaths: { srt }, segments: [] },
      destination: "current-bin",
      timeline: true,
    });
    const request = await nextRequest();
    expect(request).toMatchObject({ filePaths: [srt], destination: "current-bin" });
    expect(request).not.toHaveProperty("timeline");
    await post("result", { id: request.id });
    await done;
  });

  test("ignores an in-flight poll that finishes after close()", async () => {
    await bridge.setEnabled(true);
    const { promise: bodyGate, resolve: releaseBody } = Promise.withResolvers<void>();
    const { promise: reading, resolve: markReading } = Promise.withResolvers<void>();
    const req = {
      method: "POST",
      url: "/v1/poll",
      headers: {
        host: `localhost:${bridge.port}`,
        "content-type": "application/json",
        authorization: `Bearer ${bridge.pairingKey}`,
      },
      async *[Symbol.asyncIterator]() {
        markReading();
        await bodyGate;
        yield Buffer.from(JSON.stringify({ project }));
      },
    };
    let statusCode = 0;
    const res = {
      setHeader() {},
      writeHead(code: number) {
        statusCode = code;
      },
      end() {},
    };

    const handled = (
      bridge as unknown as { handle: (req: unknown, res: unknown) => Promise<void> }
    ).handle(req, res);
    await reading;
    bridge.close();
    releaseBody();
    await handled;

    expect(statusCode).toBe(503);
    expect(bridge.status.connected).toBe(false);
    expect(bridge.status.project).toBeNull();
    expect(statuses.every((s) => !s.connected)).toBe(true);
  });

  test("rejects empty filePaths in importWorkflow", async () => {
    await bridge.setEnabled(true);
    await poll();
    await expect(bridge.importWorkflow(project.id, [], "current-bin")).rejects.toThrow(
      "No files to import",
    );
    expect(await poll()).toBeNull();
  });
});

describe("Premiere Pro outputs", () => {
  test("collects all stems and remuxed video without duplicating legacy aliases", async () => {
    const drums = join(dir, "drums.wav");
    const video = join(dir, "silent.mov");
    await writeFile(drums, "drums");
    await writeFile(video, "video");
    expect(
      await premiereFiles({
        stemPaths: { vocals: audio, drums },
        vocalsPath: audio,
        instrumentalPath: null,
        remuxedVideoPath: video,
      }),
    ).toEqual([audio, drums, video]);
    expect(await premiereFiles({ outputPath: video })).toEqual([video]);
    await expect(premiereFiles({ outputPath: join(dir, "missing.mp4") })).rejects.toThrow(
      "missing",
    );
  });

  test("prefers SRT and generates a non-clobbering sidecar if only text was exported", async () => {
    const srt = join(dir, "scene.postkit.srt");
    const txt = join(dir, "scene.txt");
    await writeFile(srt, "keep");
    await writeFile(txt, "Hello");
    const segments = [{ text: "Hello", startMs: 10, endMs: 1070 }];
    expect(await premiereFiles({ outputPaths: { txt, srt }, segments })).toEqual([srt]);
    const [generated] = await premiereFiles({ outputPaths: { txt }, segments });
    expect(generated).toBe(join(dir, "scene.postkit-2.srt"));
    expect(await readFile(generated!, "utf8")).toContain("00:00:00,010 --> 00:00:01,070\nHello");
    expect(await readFile(srt, "utf8")).toBe("keep");
    await expect(premiereFiles({ outputPaths: { txt }, segments: [] })).rejects.toThrow(
      "timed captions",
    );
  });
});
