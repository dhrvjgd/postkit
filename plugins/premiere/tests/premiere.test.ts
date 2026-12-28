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
  return {
    getId: () => path,
    getMediaFilePath: async () => path,
    isOffline: async () => false,
    ...fields,
  };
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
  const capturing = new Set<string>();
  const ppro: any = {
    Project: { getActiveProject: async () => active },
    ProjectItem: { cast: (item: unknown) => item },
    FolderItem: { cast: (item: unknown) => item },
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
      addGlobalEventListener: (name: string, fn: () => void, capture = false) => {
        if (capture) capturing.add(name);
        listeners.set(name, fn);
      },
      removeGlobalEventListener: (name: string, fn: () => void, capture = false) => {
        if (listeners.get(name) === fn && capturing.has(name) === capture) listeners.delete(name);
      },
    },
  };
  return { ppro, active, root, listeners, capturing };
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

function timelineHost() {
  const { ppro, active, root } = host();
  const sequence = {
    guid: "sequence-a",
    getPlayerPosition: async () => ({ ticks: "2500" }),
    getVideoTrackCount: async () => 2,
    getAudioTrackCount: async () => 3,
  };
  const old = clip(request.filePaths[0]!, { getId: () => "old" });
  const items = request.filePaths.map((path, i) =>
    clip(path.replaceAll("\\", "/").toLowerCase(), { getId: () => String(i) }),
  );
  const children = [old];
  root.getItems = async () => children;
  active.importFiles.mockImplementation(async () => {
    children.push(...items.slice().reverse());
    return true;
  });
  active.getActiveSequence.mockResolvedValue(sequence);
  active.lockedAccess = (callback: () => void) => callback();
  const addAction = mock(() => true);
  active.executeTransaction = mock((callback: (actions: any) => void) => {
    callback({ addAction });
    return true;
  });
  const insert = mock((...args: unknown[]) => args);
  ppro.SequenceEditor = { getEditor: () => ({ createInsertProjectItemAction: insert }) };
  return { ppro, active, root, sequence, items, insert, addAction };
}

const timelineRequest = { ...request, timeline: true };

test("timeline aligns new stems at the playhead in one undoable edit", async () => {
  const { ppro, active, items, insert, addAction } = timelineHost();
  await premiere.importOutputs(ppro, timelineRequest, () => true);
  expect(active.executeTransaction).toHaveBeenCalledTimes(1);
  expect(insert.mock.calls).toEqual([
    [items[0], { ticks: "2500" }, 2, 3, true],
    [items[1], { ticks: "2500" }, 2, 4, true],
  ]);
  expect(addAction).toHaveBeenCalledTimes(2);
});

test("timeline uses the chosen bin and matches video by path", async () => {
  const { ppro, active, root, items, insert } = timelineHost();
  const bin = { name: "Mix" };
  active.getInsertionBin = async () => bin;
  ppro.FolderItem = { cast: mock(() => root) };
  const filePaths = ["C:\\Mix\\video.mov"];
  items.splice(0, items.length, clip(filePaths[0]!, { getId: () => "video" }));
  await premiere.importOutputs(
    ppro,
    { ...timelineRequest, filePaths, destination: "current-bin" },
    () => true,
  );
  expect(active.importFiles).toHaveBeenCalledWith(filePaths, true, bin, false);
  expect(ppro.FolderItem.cast).toHaveBeenCalledWith(bin);
  expect(insert).toHaveBeenCalledWith(items[0], { ticks: "2500" }, 2, 3, true);
});

test("timeline needs an open sequence before importing", async () => {
  const { ppro, active } = timelineHost();
  active.getActiveSequence.mockResolvedValue(null);
  await expect(premiere.importOutputs(ppro, timelineRequest, () => true)).rejects.toThrow(
    "Open a sequence",
  );
  expect(active.importFiles).not.toHaveBeenCalled();
});

test("a changed sequence or missing new clip leaves the import in the Project panel", async () => {
  for (const reason of ["sequence", "missing", "disconnect"]) {
    const { ppro, active, items, insert, sequence } = timelineHost();
    if (reason === "sequence")
      active.getActiveSequence.mockResolvedValueOnce(sequence).mockResolvedValue({ guid: "other" });
    if (reason === "missing") items.shift();
    const connected = () => reason !== "disconnect" || !active.importFiles.mock.calls.length;
    await expect(premiere.importOutputs(ppro, timelineRequest, connected)).rejects.toThrow(
      "Project panel",
    );
    expect(active.importFiles).toHaveBeenCalledTimes(1);
    expect(insert).not.toHaveBeenCalled();
  }
});

test("a failed timeline transaction reports the partial import", async () => {
  const { ppro, active } = timelineHost();
  active.executeTransaction.mockReturnValue(false);
  await expect(premiere.importOutputs(ppro, timelineRequest, () => true)).rejects.toThrow(
    "timeline edit",
  );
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
      // Reject a URL the installed plugin did not declare, before it can reach PostKit.
      if (!manifest.requiredPermissions.network.domains.includes(new URL(url).origin)) {
        throw new Error("Permission denied to the url " + url + ". Manifest entry not found.");
      }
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
      this.status = reply.status ?? (reply.error ? 401 : 200);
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
    Error,
    console,
    setTimeout: (fn: () => unknown, ms: number) => {
      timers.set(ms, () => {
        timers.delete(ms);
        return fn();
      });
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

test("the panel declares only the local PostKit origin and can poll it", async () => {
  const { controls, requests } = await panel(host().ppro, () => ({ request: null }));
  await flush();
  expect(controls.message.textContent).toBe("");
  expect(controls.connection.textContent).toBe("Connected");
  expect(manifest.requiredPermissions.network.domains).toEqual(["http://localhost:47831"]);
  expect(requests[0].url).toBe("http://localhost:47831/v1/poll");
});

test("an older desktop rejecting localhost prompts an update without losing the key", async () => {
  // An OPTIONS preflight failure can hide the HTTP status from XMLHttpRequest.
  for (const failure of [{ status: 403, error: "Invalid origin." }, null]) {
    let updated = false;
    const { controls, timers, secureStorage, hooks } = await panel(host().ppro, () =>
      updated ? { request: null } : failure,
    );
    await flush();
    expect(controls.message.textContent).toMatch(/update the PostKit desktop app/i);
    expect(secureStorage.removeItem).not.toHaveBeenCalled();
    updated = true;
    timers.get(1500)!();
    await flush();
    expect(controls.connection.textContent).toBe("Connected");
    expect(controls.message.textContent).toBe("");
    hooks.hide();
  }
});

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

async function nextPoll(timers: Map<number, () => unknown>) {
  timers.get(1500)!();
  await flush();
  await timers.get(70)?.();
}

for (const source of ["Project", "Timeline"]) {
  test(`audio selected in the ${source} shows actions even without a selection event`, async () => {
    const selected: any[] = [];
    const tracks: any[] = [];
    const { ppro } = host(selected, tracks);
    const { controls, timers, hooks } = await panel(ppro, () => ({ request: null }));
    await flush();
    await timers.get(70)!();
    expect(controls.connection.textContent).toBe("Connected");
    expect(controls.actions.style.display).toBe("none");

    const voice = clip("/Edit/voice.wav");
    if (source === "Project") selected.push(voice);
    else tracks.push({ getProjectItem: async () => voice });
    await nextPoll(timers);
    expect(controls.selection.textContent).toBe("voice.wav");
    expect(controls.actions.style.display).toBe("flex");
    expect(controls.transcribe.style.display).toBe("flex");
    expect(controls.transcribe.disabled).toBe(false);
    expect(controls["vocal-separator"].style.display).toBe("flex");
    expect(controls["vocal-separator"].disabled).toBe(false);
    expect(controls["hdr-to-sdr"].style.display).toBe("none");
    selected.length = tracks.length = 0;
    await nextPoll(timers);
    expect(controls.actions.style.display).toBe("none");
    hooks.hide();
    expect(timers.size).toBe(0);
  });
}

test("a missed selection change wins over stale media in the other panel", async () => {
  const selected = [clip("/Edit/old.wav")];
  const tracks: any[] = [];
  const { ppro, listeners } = host(selected, tracks);
  const { controls, timers, hooks } = await panel(ppro, () => ({ request: null }));
  await flush();
  await timers.get(70)!();
  expect(controls.selection.textContent).toBe("old.wav");

  const path = mock(async () => "/Edit/new.wav");
  tracks.push({ getProjectItem: async () => clip("/Edit/new.wav", { getMediaFilePath: path }) });
  await nextPoll(timers);
  expect(controls.selection.textContent).toBe("new.wav");
  await nextPoll(timers);
  expect(controls.selection.textContent).toBe("new.wav");
  expect(path).toHaveBeenCalledTimes(1);

  tracks.length = 0;
  listeners.get("timeline")!();
  await timers.get(70)!();
  await nextPoll(timers);
  expect(controls.actions.style.display).toBe("none");
  selected[0] = clip("/Edit/another.wav");
  await nextPoll(timers);
  expect(controls.selection.textContent).toBe("another.wav");
  hooks.hide();
});

test("a missed switch to the timeline before Send never queues stale Project audio", async () => {
  const tracks: any[] = [];
  const { ppro } = host([clip("/Edit/old.wav")], tracks);
  const { controls, timers, requests, hooks } = await panel(ppro, () => ({ request: null }));
  await flush();
  await timers.get(70)!();
  tracks.push({ getProjectItem: async () => clip("/Edit/new.wav") });
  controls.transcribe.click();
  await flush();
  expect(requests).toHaveLength(1);
  expect(controls.message.textContent).toContain("selection changed");
  await timers.get(70)?.();
  expect(controls.selection.textContent).toBe("new.wav");
  hooks.hide();
});

test("a late clear event from the other panel cannot hide newly selected audio", async () => {
  const tracks: any[] = [];
  const { ppro, listeners } = host([], tracks);
  const { controls, timers, hooks } = await panel(ppro, () => ({ request: null }));
  await flush();
  await timers.get(70)!();
  tracks.push({ getProjectItem: async () => clip("/Edit/voice.wav") });
  listeners.get("timeline")!();
  listeners.get("project")!();
  await timers.get(70)!();
  await nextPoll(timers);
  expect(controls.selection.textContent).toBe("voice.wav");
  // Premiere can also deliver the clear after the timeline has already rendered.
  listeners.get("project")!();
  await timers.get(70)!();
  await nextPoll(timers);
  expect(controls.selection.textContent).toBe("voice.wav");
  hooks.hide();
});

test("rapid timeline events keep the last selection even while polling", async () => {
  const tracks: any[] = [];
  const { ppro, listeners } = host([clip("/Edit/old.wav")], tracks);
  const { controls, timers, hooks } = await panel(ppro, () => ({ request: null }));
  await flush();
  await timers.get(70)!();
  tracks.push({ getProjectItem: async () => clip("/Edit/new.wav") });
  listeners.get("timeline")!();
  listeners.get("timeline")!();
  await nextPoll(timers);
  expect(controls.selection.textContent).toBe("new.wav");
  await nextPoll(timers);
  expect(controls.selection.textContent).toBe("new.wav");
  hooks.hide();
});

test("the first timeline event takes precedence over a pre-existing Project highlight", async () => {
  const { ppro, listeners } = host(
    [clip("/Edit/old.wav")],
    [{ getProjectItem: async () => clip("/Edit/voice.wav") }],
  );
  const { controls, timers, hooks } = await panel(ppro, () => ({ request: null }));
  await flush();
  listeners.get("timeline")!();
  await timers.get(70)!();
  await nextPoll(timers);
  expect(controls.selection.textContent).toBe("voice.wav");
  hooks.hide();
});

test("timeline audio can be sent with unavailable selection listeners and no Project view", async () => {
  const tracks: any[] = [];
  const { ppro } = host([], tracks);
  ppro.EventManager.addGlobalEventListener = () => {
    throw new Error("Unavailable");
  };
  ppro.ProjectUtils.getSelection = async () => {
    throw new Error("No Project view");
  };
  const { controls, requests, timers, hooks } = await panel(ppro, () => ({
    request: null,
    count: 1,
  }));
  await flush();
  await timers.get(70)!();
  tracks.push({ getProjectItem: async () => clip("/Edit/voice.wav") });
  await nextPoll(timers);
  expect(controls.selection.textContent).toBe("voice.wav");
  controls.transcribe.click();
  await flush();
  expect(requests.at(-1).body.filePaths).toEqual(["/Edit/voice.wav"]);
  hooks.hide();
});

test("pair, follow a timeline selection, send, and close without leaving listeners", async () => {
  const { ppro, listeners, capturing } = host(
    [],
    [{ getProjectItem: async () => clip("/Edit/voice.wav") }],
  );
  const { controls, hooks, requests, secureStorage, timers } = await panel(ppro, (route) =>
    route === "poll" ? { request: null } : { ok: true, count: 1 },
  );
  await flush();
  expect(secureStorage.setItem).toHaveBeenCalledWith("postkit-pairing-key", key);
  expect(requests[0]).toEqual({
    method: "POST",
    url: "http://localhost:47831/v1/poll",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: { project, pluginVersion: manifest.version, supportsTimeline: true },
  });
  expect(capturing.has("project")).toBe(true);
  expect(capturing.has("timeline")).toBe(false);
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
