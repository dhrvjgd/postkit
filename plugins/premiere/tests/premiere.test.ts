/* eslint-disable @typescript-eslint/no-explicit-any -- simulated Premiere/UXP hosts are untyped */
import { expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import manifest from "../manifest.json";
import * as premiere from "../src/premiere.ts";

const project = { id: "project-a", name: "Edit.prproj" };
const request = {
  id: "import-a",
  projectId: project.id,
  filePaths: ["C:\\Mix\\voice.wav", "C:\\Mix\\music.wav"],
};
const key = "a".repeat(32);

function clip(path: string, fields: Record<string, unknown> = {}): any {
  return { getMediaFilePath: async () => path, isOffline: async () => false, ...fields };
}

function host(selected: any[] = [], tracks: any[] = []): any {
  const root = {};
  const active: any = {
    name: project.name,
    guid: { toString: () => project.id },
    getRootItem: async () => root,
    importFiles: mock(async () => true),
    getActiveSequence: mock(async () => ({
      getSelection: async () => ({ getTrackItems: async () => tracks }),
    })),
  };
  const listeners = new Map<string, () => void>();
  const ppro: any = {
    Project: { getActiveProject: async () => active },
    ProjectUtils: { getSelection: async () => ({ getItems: async () => selected }) },
    ClipProjectItem: { cast: (item: unknown) => item },
    Constants: {
      ProjectEvent: {
        PROJECT_ITEM_SELECTION_CHANGED: "project",
        ACTIVATED: "open",
        CLOSED: "close",
      },
      SequenceEvent: { SELECTION_CHANGED: "timeline", ACTIVATED: "activate", CLOSED: "closed" },
    },
    EventManager: {
      addGlobalEventListener: (name: string, fn: () => void) => listeners.set(name, fn),
      removeGlobalEventListener: (name: string, fn: () => void) => {
        if (listeners.get(name) === fn) listeners.delete(name);
      },
    },
  };
  return { ppro, active, root, listeners };
}

test("Project selection excludes bins, offline, merged, multicam and still images", async () => {
  const { ppro, active } = host([
    null,
    clip("/Edit/offline.wav", { isOffline: () => true }),
    clip("/Edit/merged.mov", { isMergedClip: () => true }),
    clip("/Edit/multi.mov", { isMulticamClip: () => true }),
    clip("/Edit/frame.png"),
    clip("/Edit/voice.wav"),
    clip("/Edit/silent.mov", { getAudioChannelCount: () => null }),
  ]);
  const selection = await premiere.getSelection(ppro, active, "Project");
  expect(selection!.skipped).toBe(5);
  expect(premiere.pathsForTool(selection, "transcribe")).toEqual(["/Edit/voice.wav"]);
  expect(premiere.pathsForTool(selection, "hdr-to-sdr")).toEqual(["/Edit/silent.mov"]);
  expect(active.getActiveSequence).not.toHaveBeenCalled();
});

test("linked timeline items resolve to one whole source, clearing the selection hides it", async () => {
  const track = { getProjectItem: async () => clip("C:\\Media\\Scene.MOV") };
  const tracks = [track, track];
  const { ppro, active } = host([clip("C:\\Media\\stale.wav")], tracks);
  const selection = await premiere.getSelection(ppro, active, "Timeline");
  expect(premiere.pathsForTool(selection, "vocal-separator")).toEqual(["C:\\Media\\Scene.MOV"]);
  tracks.length = 0;
  expect((await premiere.getSelection(ppro, active, "Timeline"))!.files).toEqual([]);
});

test("project import never touches a sequence and propagates Premiere failures", async () => {
  const { ppro, active, root } = host();
  await premiere.importOutputs(ppro, request, () => true);
  expect(active.importFiles).toHaveBeenCalledWith(request.filePaths, true, root, false);
  active.importFiles.mockResolvedValue(false);
  await expect(
    premiere.importOutputs(ppro, { ...request, filePaths: ["/Edit/voice.srt"] }, () => true),
  ).rejects.toThrow("could not import");
  expect(active.getActiveSequence).not.toHaveBeenCalled();
});

test("uses the current import bin only when requested", async () => {
  const { ppro, active } = host();
  const bin = { name: "Dialog" };
  active.getInsertionBin = mock(async () => bin);
  await premiere.importOutputs(ppro, { ...request, destination: "current-bin" }, () => true);
  expect(active.importFiles).toHaveBeenCalledWith(request.filePaths, true, bin, false);
  expect(active.getActiveSequence).not.toHaveBeenCalled();
});

test("a project switch while resolving the bin, disconnect or invalid path cancels import", async () => {
  const { ppro, active } = host();
  await expect(premiere.importOutputs(ppro, request, () => false)).rejects.toThrow("changed");
  for (const path of [
    "relative.mov",
    "https://example.org/clip.mp4",
    "/Edit/app.exe",
    "\\\\server\\x.wav",
  ]) {
    await expect(
      premiere.importOutputs(ppro, { ...request, filePaths: [path] }, () => true),
    ).rejects.toThrow("unsupported");
  }
  active.getRootItem = async () => {
    ppro.Project.getActiveProject = async () => ({ name: project.name, guid: "different" });
    return {};
  };
  await expect(premiere.importOutputs(ppro, request, () => true)).rejects.toThrow("changed");
  expect(active.importFiles).not.toHaveBeenCalled();
});

// Exercise the actual entrypoint, button wiring and transport in a simulated UXP context,
// using the same bundled panel.js that ships in the CCX.
async function loadPanel(ppro: unknown, respond: (route: string) => any, ready = true) {
  const bundled = await Bun.build({
    entrypoints: [import.meta.dir + "/../src/panel.ts"],
    target: "browser",
    format: "iife",
    external: ["premierepro", "uxp"],
    minify: true,
  });
  if (!bundled.success) {
    for (const log of bundled.logs) console.error(log);
    throw new Error("Failed to bundle the panel for tests.");
  }
  const code = await bundled.outputs[0]!.text();
  const html = readFileSync(import.meta.dir + "/../index.html", "utf8");
  const controls: Record<string, any> = {};
  for (const [, id] of html.matchAll(/ id="([^"]+)"/g)) {
    controls[id] = {
      style: {},
      addEventListener(this: Record<string, unknown>, name: string, fn: unknown) {
        this[name] = fn;
      },
    };
  }
  const requests: any[] = [];
  class XHR {
    headers: Record<string, string> = {};
    method = "";
    url = "";
    status = 0;
    response: unknown = null;
    responseType = "";
    timeout = 0;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    open(method: string, url: string) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(name: string, value: string) {
      this.headers[name] = value;
    }
    send(body: string) {
      requests.push({
        method: this.method,
        url: this.url,
        headers: this.headers,
        body: JSON.parse(body),
      });
      const reply = respond(this.url.split("/").pop()!);
      if (!reply) return this.onerror?.();
      this.status = reply.error ? 401 : 200;
      this.response = reply;
      this.onload?.();
    }
  }
  let hooks: any;
  const secureStorage = {
    getItem: mock(async () => null),
    setItem: mock(async () => {}),
    removeItem: mock(async () => {}),
  };
  const uxp = {
    storage: { secureStorage },
    versions: { plugin: manifest.version, uxp: "uxp-8.1.0" },
    entrypoints: {
      setup: (options: any) => {
        // UXP rejects the entire registration if a plugin object omits create.
        if (options.plugin && typeof options.plugin.create !== "function") {
          throw new Error("UXP requires plugin.create");
        }
        hooks = options.panels[manifest.entrypoints[0]!.id];
        options.plugin?.create();
      },
    },
  };
  const timers = new Map<number, () => unknown>();
  const modules: Record<string, unknown> = { uxp, premierepro: ppro };
  const events = new EventTarget();
  runInNewContext(code, {
    require: (name: string) => modules[name],
    document: {
      getElementById: (id: string) => (ready ? controls[id] : null),
      addEventListener: events.addEventListener.bind(events),
    },
    XMLHttpRequest: XHR,
    console,
    setTimeout: (fn: () => unknown, ms: number) => {
      timers.set(ms, fn);
      return ms;
    },
    clearTimeout: (ms: number) => timers.delete(ms),
  });
  const finishLoading = () => {
    ready = true;
    events.dispatchEvent(new Event("DOMContentLoaded"));
  };
  return { controls, hooks, requests, secureStorage, timers, finishLoading };
}

async function panel(ppro: unknown, respond: (route: string) => any) {
  const loaded = await loadPanel(ppro, respond);
  const { controls, hooks } = loaded;
  hooks.show();
  controls.key.value = key;
  controls.connect.click();
  return loaded;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("UXP accepts the plugin hooks and enables Connect before pairing", async () => {
  const { controls, requests } = await loadPanel(host().ppro, () => ({
    request: null,
  }));
  expect(controls.message.textContent).toBe("");
  expect(controls.connect.disabled).toBe(false);
  expect(requests).toHaveLength(0);
  controls.key.value = key;
  controls.connect.click();
  await flush();
  expect(controls.connection.textContent).toBe("Connected");
});

test("pairing works when Premiere shows the panel before the controls exist", async () => {
  const { ppro } = host();
  const { hooks, controls, finishLoading, requests } = await loadPanel(
    ppro,
    () => ({ request: null }),
    false,
  );
  hooks.show();
  finishLoading();
  expect(controls.pair.style.display).toBe("flex");
  expect(controls.session.style.display).toBe("none");
  expect(controls.connect.disabled).toBe(false);
  controls.key.value = key;
  controls.connect.click();
  await flush();
  expect(requests).toHaveLength(1);
  expect(controls.connection.textContent).toBe("Connected");
  hooks.hide();
});

test("the pairing form is usable without an initial show callback", async () => {
  const { controls, hooks } = await loadPanel(host().ppro, () => null);
  expect(controls.pair.style.display).toBe("flex");
  controls.key.value = "";
  controls.connect.click();
  expect(controls.message.textContent).toContain("32-character key");
  hooks.hide();
  hooks.show();
  expect(controls.message.textContent).toBe("");
});

test("finishing startup while hidden waits for the next show before restoring a key", async () => {
  const { hooks, finishLoading, secureStorage } = await loadPanel(host().ppro, () => null, false);
  hooks.show();
  hooks.hide();
  finishLoading();
  expect(secureStorage.getItem).not.toHaveBeenCalled();
  hooks.show();
  hooks.show();
  expect(secureStorage.getItem).toHaveBeenCalledTimes(1);
});

test("a missing Premiere API leaves the pairing form visible with an error", async () => {
  const { controls, requests } = await panel(undefined, () => null);
  expect(controls.pair.style.display).toBe("flex");
  expect(controls.session.style.display).toBe("none");
  expect(controls.message.textContent).toBeTruthy();
  expect(requests).toHaveLength(0);
});

test("pair, follow a timeline selection, send, and close without leaving listeners", async () => {
  const { ppro, listeners } = host([], [{ getProjectItem: async () => clip("/Edit/voice.wav") }]);
  const { controls, hooks, requests, secureStorage, timers } = await panel(ppro, (route) =>
    route === "poll" ? { request: null } : { ok: true, count: 1 },
  );
  await flush();
  expect(secureStorage.setItem).toHaveBeenCalledWith("postkit-pairing-key", key);
  expect(requests[0]).toEqual({
    method: "POST",
    url: "http://127.0.0.1:47831/v1/poll",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: { project, pluginVersion: manifest.version },
  });
  listeners.get("timeline")!();
  await timers.get(70)!();
  expect(controls.transcribe.style.display).toBe("flex");
  expect(controls["hdr-to-sdr"].style.display).toBe("none");
  controls["vocal-separator"].click();
  await flush();
  expect(requests[1].body).toEqual({
    project,
    tool: "vocal-separator",
    filePaths: ["/Edit/voice.wav"],
  });
  hooks.hide();
  expect(listeners.size).toBe(0);
  expect(timers.size).toBe(0);
});

test("retrying a lost acknowledgement never repeats import", async () => {
  const { ppro, active } = host();
  let attempts = 0;
  const { requests } = await panel(ppro, (route) =>
    route === "poll" ? { request } : ++attempts === 1 ? null : { ok: true },
  );
  await flush();
  expect(active.importFiles).toHaveBeenCalledTimes(1);
  expect(requests.slice(1).map((r: any) => r.body)).toEqual([
    { id: request.id },
    { id: request.id },
  ]);
});

test("a rejected key is forgotten and polling stops", async () => {
  const { ppro } = host();
  const { controls, timers, secureStorage } = await panel(ppro, () => ({ error: "Pair again" }));
  await flush();
  expect(controls.message.textContent).toBe("Pair again");
  expect(controls.pair.style.display).toBe("flex");
  expect(secureStorage.setItem).not.toHaveBeenCalled();
  expect(secureStorage.removeItem).toHaveBeenCalledTimes(1);
  expect(timers.size).toBe(0);
});
