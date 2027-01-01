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

test("one unreadable channel count or non-local path cannot block other source clips", async () => {
  const { ppro, active } = host([
    clip("/Edit/voice.wav"),
    clip("/Edit/picture.mov", {
      getAudioChannelCount: async () => {
        throw new Error("No channel metadata");
      },
    }),
    clip("https://example.org/remote.wav"),
    clip("\\\\server\\share\\network.mov"),
  ]);
  const selection = await premiere.getSelection(ppro, active, "Project");
  expect(selection!.skipped).toBe(2);
  expect(premiere.pathsForTool(selection, "transcribe")).toEqual(["/Edit/voice.wav"]);
  expect(premiere.pathsForTool(selection, "hdr-to-sdr")).toEqual(["/Edit/picture.mov"]);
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
    let text = "";
    controls[id] = {
      style: {},
      children: [],
      get textContent() {
        return text;
      },
      set textContent(value: string) {
        text = value;
        if (value === "") this.children.length = 0;
      },
      appendChild(child: any) {
        this.children.push(child);
      },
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
  let nextTimerId = 1;
  const timers = new Map<number, { ms: number; run: () => unknown }>();
  const modules: Record<string, unknown> = { uxp, premierepro: ppro };
  const events = new EventTarget();
  runInNewContext(code, {
    require: (name: string) => modules[name],
    document: {
      createElement: () => ({
        setAttribute: mock(),
        addEventListener(this: Record<string, unknown>, name: string, fn: unknown) {
          this[name] = fn;
        },
      }),
      getElementById: (id: string) => (ready ? controls[id] : null),
      addEventListener: events.addEventListener.bind(events),
    },
    XMLHttpRequest: XHR,
    Error,
    console,
    setTimeout: (fn: () => unknown, ms: number) => {
      const id = nextTimerId++;
      timers.set(id, { ms, run: () => fn() });
      return id;
    },
    clearTimeout: (id: number) => timers.delete(id),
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

type FakeTimers = Map<number, { ms: number; run: () => unknown }>;

const runTimer = (timers: FakeTimers, ms: number) => {
  for (const [id, entry] of timers) {
    if (entry.ms === ms) {
      timers.delete(id);
      return entry.run();
    }
  }
  return undefined;
};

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
    runTimer(timers, 1500);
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

async function nextPoll(timers: FakeTimers) {
  runTimer(timers, 1500);
  await flush();
  await runTimer(timers, 70);
}

for (const source of ["Project", "Timeline"]) {
  test(`audio selected in the ${source} shows actions even without a selection event`, async () => {
    const selected: any[] = [];
    const tracks: any[] = [];
    const { ppro } = host(selected, tracks);
    const { controls, timers, hooks } = await panel(ppro, () => ({ request: null }));
    await flush();
    await runTimer(timers, 70);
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

test("Audio Cleanup is available only when the connected desktop supports it", async () => {
  const { ppro } = host([clip("/Edit/voice.wav")]);
  const legacy = ["transcribe", "vocal-separator", "hdr-to-sdr"];
  let handoffTools: string[] | undefined;
  const { controls, timers, requests, hooks } = await panel(ppro, (route) =>
    route === "poll" ? { request: null, handoffTools } : { ok: true, count: 1 },
  );
  await flush();
  await runTimer(timers, 70);
  expect(controls["audio-cleanup"].style.display).toBe("none");
  handoffTools = [...legacy, "audio-cleanup"];
  await nextPoll(timers);
  expect(controls["audio-cleanup"].style.display).toBe("flex");
  controls["audio-cleanup"].click();
  await flush();
  expect(requests.at(-1).body).toEqual({
    project,
    tool: "audio-cleanup",
    filePaths: ["/Edit/voice.wav"],
  });
  handoffTools = undefined;
  await nextPoll(timers);
  expect(controls["audio-cleanup"].style.display).toBe("none");
  hooks.hide();
});

test("a missed selection change wins over stale media in the other panel", async () => {
  const selected = [clip("/Edit/old.wav")];
  const tracks: any[] = [];
  const { ppro, listeners } = host(selected, tracks);
  const { controls, timers, hooks } = await panel(ppro, () => ({ request: null }));
  await flush();
  await runTimer(timers, 70);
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
  await runTimer(timers, 70);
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
  await runTimer(timers, 70);
  tracks.push({ getProjectItem: async () => clip("/Edit/new.wav") });
  controls.transcribe.click();
  await flush();
  expect(requests).toHaveLength(1);
  expect(controls.message.textContent).toContain("selection changed");
  await runTimer(timers, 70);
  expect(controls.selection.textContent).toBe("new.wav");
  hooks.hide();
});

test("a late clear event from the other panel cannot hide newly selected audio", async () => {
  const tracks: any[] = [];
  const { ppro, listeners } = host([], tracks);
  const { controls, timers, hooks } = await panel(ppro, () => ({ request: null }));
  await flush();
  await runTimer(timers, 70);
  tracks.push({ getProjectItem: async () => clip("/Edit/voice.wav") });
  listeners.get("timeline")!();
  listeners.get("project")!();
  await runTimer(timers, 70);
  await nextPoll(timers);
  expect(controls.selection.textContent).toBe("voice.wav");
  // Premiere can also deliver the clear after the timeline has already rendered.
  listeners.get("project")!();
  await runTimer(timers, 70);
  await nextPoll(timers);
  expect(controls.selection.textContent).toBe("voice.wav");
  hooks.hide();
});

test("rapid timeline events keep the last selection even while polling", async () => {
  const tracks: any[] = [];
  const { ppro, listeners } = host([clip("/Edit/old.wav")], tracks);
  const { controls, timers, hooks } = await panel(ppro, () => ({ request: null }));
  await flush();
  await runTimer(timers, 70);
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
  await runTimer(timers, 70);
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
  await runTimer(timers, 70);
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
  await runTimer(timers, 70);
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

const exportRequest = {
  ...request,
  kind: "export" as const,
  outputPath: "C:\\Temp\\postkit-workflow-ab1234\\timeline.wav",
  presetPath: "C:\\Premiere\\Waveform Audio.epr",
  sequenceId: "sequence-a",
};

function exportHost() {
  const { ppro, active, listeners } = host();
  const sequence = {
    name: "My edit",
    guid: exportRequest.sequenceId,
    getAudioTrackCount: async () => 2,
    getEndTime: async () => ({ seconds: 40 }),
    getSelection: async () => null,
  };
  active.getActiveSequence = mock(async () => sequence);
  const encoder = { exportSequence: mock(async () => true) };
  ppro.EncoderManager = {
    getManager: () => encoder,
    getExportFileExtension: mock(async () => ".wav"),
  };
  ppro.Constants.ExportType = { IMMEDIATELY: 2 };
  return { ppro, active, sequence, encoder, listeners };
}

test("the timeline panel launches saved workflows with no clip selection and renders the full sequence once", async () => {
  const { ppro, sequence, encoder } = exportHost();
  let launched = false;
  const { controls, requests, timers, hooks } = await panel(ppro, (route) => {
    if (route === "workflow") launched = true;
    if (route === "poll")
      return {
        request: launched ? exportRequest : null,
        workflows: { items: [{ id: "clean", name: "Clean audio" }], busy: launched, message: "" },
      };
    return { ok: true };
  });
  await flush();
  expect(requests[0].body).toMatchObject({
    supportsWorkflows: true,
    sequence: { id: sequence.guid, name: sequence.name },
  });
  expect(controls.workflows.style.display).toBe("flex");
  const button = controls.recipes.children[0];
  expect(button.textContent).toBe("Start Clean audio");
  await button.click();
  expect(requests.at(-1).body).toEqual({
    id: "clean",
    sequenceId: sequence.guid,
    projectId: project.id,
  });
  await nextPoll(timers);
  expect(encoder.exportSequence).toHaveBeenCalledTimes(1);
  expect(encoder.exportSequence).toHaveBeenCalledWith(
    sequence,
    2,
    exportRequest.outputPath,
    exportRequest.presetPath,
    true,
  );
  expect(requests.at(-1).body).toEqual({ id: exportRequest.id });
  hooks.hide();
});

test("rejects an unsafe export location, non-WAV preset, stale sequence and disconnected panel", async () => {
  const { ppro, encoder, sequence } = exportHost();
  for (const invalid of [
    { outputPath: "C:\\clips\\timeline.wav" },
    { outputPath: "/tmp/../postkit-workflow-abc/timeline.wav" },
    { presetPath: "https://example.org/wav.epr" },
    { projectId: "another" },
    { sequenceId: "old" },
  ]) {
    await expect(
      premiere.exportTimelineAudio(ppro, { ...exportRequest, ...invalid }, () => true),
    ).rejects.toThrow();
  }
  await expect(premiere.exportTimelineAudio(ppro, exportRequest, () => false)).rejects.toThrow(
    "changed",
  );
  ppro.EncoderManager.getExportFileExtension = async () => "mp4";
  await expect(premiere.exportTimelineAudio(ppro, exportRequest, () => true)).rejects.toThrow(
    "Waveform Audio",
  );
  ppro.EncoderManager.getExportFileExtension = async () => {
    sequence.guid = "different";
    return "wav";
  };
  await expect(premiere.exportTimelineAudio(ppro, exportRequest, () => true)).rejects.toThrow(
    "changed",
  );
  expect(encoder.exportSequence).not.toHaveBeenCalled();
});

test("a rejected export reports failure to the desktop without trying to import anything", async () => {
  const { ppro, encoder, active } = exportHost();
  encoder.exportSequence.mockResolvedValue(false);
  const { requests, hooks } = await panel(ppro, (route) =>
    route === "poll" ? { request: exportRequest } : { ok: true },
  );
  await flush();
  expect(requests.at(-1).body.error).toContain("failed the audio export");
  expect(active.importFiles).not.toHaveBeenCalled();
  hooks.hide();
});

function makeTrackItem(start: number, end: number, selected: boolean, disabled = false) {
  let itemDisabled = disabled;
  return {
    getIsSelected: async () => selected,
    isDisabled: async () => itemDisabled,
    getStartTime: async () => ({ seconds: start }),
    getEndTime: async () => ({ seconds: end }),
    getProjectItem: async () => ({ getId: () => "same-media" }),
    getInPoint: async () => ({ seconds: 0 }),
    getOutPoint: async () => ({ seconds: end - start }),
    createSetDisabledAction: mock((value: boolean) => () => {
      itemDisabled = value;
    }),
    get state() {
      return itemDisabled;
    },
  };
}

function selectedExportHost(selectedFirst = true, selectedLast = true) {
  const { ppro, active, encoder, listeners } = exportHost();
  const a1Items = [
    makeTrackItem(0, 4, selectedFirst),
    makeTrackItem(5, 8, false),
    makeTrackItem(10, 14, selectedLast),
  ];
  const a2Items = [makeTrackItem(0, 20, false)];
  const cloneA1Items = [
    makeTrackItem(0, 4, false),
    makeTrackItem(5, 8, false),
    makeTrackItem(10, 14, false),
  ];
  const cloneA2Items = [makeTrackItem(0, 20, false)];
  const makeTrack = (items: ReturnType<typeof makeTrackItem>[], initiallyMuted = false) => {
    let muted = initiallyMuted;
    return {
      isMuted: async () => muted,
      setMute: mock(async (value: boolean) => {
        muted = value;
        return true;
      }),
      getTrackItems: () => items,
      get muted() {
        return muted;
      },
    };
  };
  const tracks = [makeTrack(a1Items), makeTrack(a2Items)];
  const cloneTracks = [makeTrack(cloneA1Items), makeTrack(cloneA2Items)];
  const range: { in?: number; out?: number } = {};
  const rangeOrder: string[] = [];
  let initialIn = 0;
  let initialOut = 20;
  let clone: {
    name: string;
    guid: string;
    getAudioTrackCount: () => Promise<number>;
    getAudioTrack: (index: number) => Promise<(typeof cloneTracks)[number]>;
    getInPoint: () => Promise<{ seconds: number }>;
    getOutPoint: () => Promise<{ seconds: number }>;
    createSetInPointAction: (time: { seconds: number }) => () => void;
    createSetOutPointAction: (time: { seconds: number }) => () => void;
  } | null = null;
  const sequence = {
    name: "My edit",
    guid: exportRequest.sequenceId,
    getAudioTrackCount: async () => tracks.length,
    getAudioTrack: async (index: number) => tracks[index],
    getEndTime: async () => ({ seconds: 20 }),
    getSelection: async () => null,
    createCloneAction: () => () => {
      clone = {
        name: "My edit Copy",
        guid: "sequence-clone",
        getAudioTrackCount: async () => cloneTracks.length,
        getAudioTrack: async (index: number) => cloneTracks[index],
        getInPoint: async () => ({ seconds: initialIn }),
        getOutPoint: async () => ({ seconds: initialOut }),
        createSetInPointAction: (time: { seconds: number }) => () => {
          rangeOrder.push("in");
          range.in = time.seconds;
        },
        createSetOutPointAction: (time: { seconds: number }) => () => {
          rangeOrder.push("out");
          range.out = time.seconds;
        },
      };
    },
  };
  active.getActiveSequence = mock(async () => sequence);
  active.getSequences = mock(async () => (clone ? [sequence, clone] : [sequence]));
  active.deleteSequence = mock(async () => {
    clone = null;
    return true;
  });
  active.setActiveSequence = mock(async () => true);
  active.lockedAccess = (fn: () => void) => fn();
  active.executeTransaction = (
    fn: (compound: { addAction: (action: () => void) => boolean }) => void,
  ) => {
    const actions: (() => void)[] = [];
    fn({
      addAction: (action) => {
        actions.push(action);
        return true;
      },
    });
    for (const action of actions) action();
    return true;
  };
  ppro.Constants.TrackItemType = { CLIP: 1 };
  return {
    ppro,
    active,
    encoder,
    listeners,
    tracks,
    cloneTracks,
    cloneA1Items,
    range,
    rangeOrder,
    setInitialRange: (inPoint: number, outPoint: number) => {
      initialIn = inPoint;
      initialOut = outPoint;
    },
    getClone: () => clone,
    sequence,
  };
}

test("reading a Premiere selection skips unrelated clips, video, muted tracks and disabled audio", async () => {
  const { ppro, tracks, sequence } = selectedExportHost();
  const scan = mock(() => []);
  for (const track of tracks) {
    Object.assign(track, { getMediaType: async () => "audio", getTrackItems: scan });
  }
  await tracks[1]!.setMute(true);
  const selected = (kind: string, index: number, disabled = false) => ({
    ...makeTrackItem(1, 3, true, disabled),
    getMediaType: async () => kind,
    getTrackIndex: async () => index,
    getType: async () => ppro.Constants.TrackItemType.CLIP,
  });
  const items = [
    selected("video", 0),
    selected("audio", 0),
    selected("audio", 1),
    selected("audio", 0, true),
  ];
  Object.assign(sequence, { getSelection: async () => ({ getTrackItems: async () => items }) });
  expect(await premiere.getSelectedAudioClips(ppro, sequence as any)).toMatchObject({
    totalSelected: 3,
    audible: [{ trackIndex: 0, start: { seconds: 1 }, end: { seconds: 3 } }],
  });
  items.length = 0;
  expect(await premiere.getSelectedAudioClips(ppro, sequence as any)).toEqual({
    totalSelected: 0,
    audible: [],
  });
  expect(scan).not.toHaveBeenCalled();
});

test("selectionOnly workflow buttons require selected timeline audio clips", async () => {
  const { ppro } = selectedExportHost(false, false);
  const { controls, hooks } = await panel(ppro, (route) =>
    route === "poll"
      ? {
          request: null,
          workflows: {
            items: [{ id: "sel", name: "Combine selected", selectionOnly: true }],
            busy: false,
            message: "",
          },
        }
      : { ok: true },
  );
  await flush();
  const button = controls.recipes.children[0];
  expect(button.textContent).toBe("Start Combine selected");
  expect(button.disabled).toBe(true);
  expect(controls.sequence.textContent).toContain("Select audio clips");
  hooks.hide();
});

async function selectedRequest(ppro: any) {
  const project = await premiere.activeProject(ppro);
  const sequence = await project?.getActiveSequence();
  const clips = await premiere.getSelectedAudioClips(ppro, sequence);
  return {
    ...exportRequest,
    scope: "selected" as const,
    selectionFingerprint: premiere.audioSelectionFingerprint(clips.audible),
  };
}

test("selected-layer export isolates selected clips on a temporary clone, exports first-to-last range, and deletes the clone", async () => {
  const { ppro, active, encoder, tracks, cloneTracks, cloneA1Items, range } = selectedExportHost();
  await premiere.exportTimelineAudio(ppro, await selectedRequest(ppro), () => true);
  expect(tracks[1].muted).toBe(false);
  expect(cloneTracks[0].muted).toBe(false);
  expect(cloneTracks[1].muted).toBe(true);
  expect(cloneA1Items[0].state).toBe(false);
  expect(cloneA1Items[1].state).toBe(true);
  expect(cloneA1Items[2].state).toBe(false);
  expect(range).toEqual({ in: 0, out: 14 });
  expect(encoder.exportSequence).toHaveBeenCalledTimes(1);
  expect(encoder.exportSequence).toHaveBeenCalledWith(
    expect.objectContaining({ guid: "sequence-clone" }),
    2,
    exportRequest.outputPath,
    exportRequest.presetPath,
    false,
  );
  expect(active.deleteSequence).toHaveBeenCalledTimes(1);
});

test("selected-layer export cleans up the clone even when export fails and rejects empty selections", async () => {
  const failing = selectedExportHost();
  failing.encoder.exportSequence.mockRejectedValue(new Error("Export aborted"));
  await expect(
    premiere.exportTimelineAudio(failing.ppro, await selectedRequest(failing.ppro), () => true),
  ).rejects.toThrow("Export aborted");
  expect(failing.active.deleteSequence).toHaveBeenCalledTimes(1);

  const empty = selectedExportHost(false, false);
  await expect(
    premiere.exportTimelineAudio(empty.ppro, await selectedRequest(empty.ppro), () => true),
  ).rejects.toThrow("Select audio clips");
  expect(empty.active.deleteSequence).not.toHaveBeenCalled();
});

test("selected-layer export stops if a selected clip is missing from the temporary sequence", async () => {
  const { ppro, active, encoder, cloneA1Items } = selectedExportHost();
  cloneA1Items.pop();
  await expect(
    premiere.exportTimelineAudio(ppro, await selectedRequest(ppro), () => true),
  ).rejects.toThrow("changed");
  expect(encoder.exportSequence).not.toHaveBeenCalled();
  expect(active.deleteSequence).toHaveBeenCalledTimes(1);
});

for (const change of ["take", "source range"]) {
  test(`selected export rejects a different ${change} at the same time in the clone`, async () => {
    const { ppro, active, tracks, cloneA1Items, encoder } = selectedExportHost(true, false);
    const source = (id: string, offset: number) => ({
      getProjectItem: async () => ({ getId: () => id }),
      getInPoint: async () => ({ seconds: offset }),
      getOutPoint: async () => ({ seconds: offset + 4 }),
    });
    Object.assign(tracks[0]!.getTrackItems()[0]!, source("original", 1));
    Object.assign(
      cloneA1Items[0]!,
      change === "take" ? source("alternate", 1) : source("original", 2),
    );
    await expect(
      premiere.exportTimelineAudio(ppro, await selectedRequest(ppro), () => true),
    ).rejects.toThrow("selected audio changed");
    expect(encoder.exportSequence).not.toHaveBeenCalled();
    expect(active.deleteSequence).toHaveBeenCalledTimes(1);
  });
}

test("an unreadable source cannot be mistaken for a verified matching take", async () => {
  const { ppro, tracks, cloneA1Items, encoder } = selectedExportHost(true, false);
  const unreadable = async () => {
    throw new Error("Premiere could not read the project item.");
  };
  tracks[0]!.getTrackItems()[0]!.getProjectItem = unreadable;
  cloneA1Items[0]!.getProjectItem = unreadable;
  await expect(
    selectedRequest(ppro).then((request) =>
      premiere.exportTimelineAudio(ppro, request, () => true),
    ),
  ).rejects.toThrow();
  expect(encoder.exportSequence).not.toHaveBeenCalled();
});

test("selected-layer export keeps the sequence the editor switched to during export", async () => {
  const { ppro, active, encoder } = selectedExportHost();
  encoder.exportSequence.mockImplementation(async () => {
    active.getActiveSequence = mock(async () => ({ guid: "other", name: "Other edit" }));
    return true;
  });
  await premiere.exportTimelineAudio(ppro, await selectedRequest(ppro), () => true);
  expect(active.setActiveSequence).not.toHaveBeenCalled();
  expect(active.deleteSequence).toHaveBeenCalledTimes(1);
});

test("selected-layer export rejects addAction returning false and setMute returning false", async () => {
  const rejectedClone = selectedExportHost();
  rejectedClone.active.executeTransaction = (fn: (compound: any) => void) => {
    fn({ addAction: () => false });
    return true;
  };
  await expect(
    premiere.exportTimelineAudio(
      rejectedClone.ppro,
      await selectedRequest(rejectedClone.ppro),
      () => true,
    ),
  ).rejects.toThrow("cloning");

  const rejectedMute = selectedExportHost();
  rejectedMute.cloneTracks[1]!.setMute.mockResolvedValue(false);
  await expect(
    premiere.exportTimelineAudio(
      rejectedMute.ppro,
      await selectedRequest(rejectedMute.ppro),
      () => true,
    ),
  ).rejects.toThrow("mute");
  expect(rejectedMute.active.deleteSequence).toHaveBeenCalledTimes(1);
});

test("selected-layer export sets Out before In when old Out precedes minStart", async () => {
  const { ppro, range, rangeOrder, setInitialRange } = selectedExportHost(false, true);
  setInitialRange(0, 5);
  await premiere.exportTimelineAudio(ppro, await selectedRequest(ppro), () => true);
  expect(range).toEqual({ in: 10, out: 14 });
  expect(rangeOrder).toEqual(["out", "in"]);
});

test("selected-layer export does not delete unknown sequences when multiple clones appear", async () => {
  const { ppro, active, sequence } = selectedExportHost();
  const unrelated = { guid: "unrelated-seq" };
  const extra = { guid: "extra-seq" };
  active.getSequences = mock(async () => [sequence]);
  active.executeTransaction = (fn: (compound: any) => void) => {
    fn({
      addAction: () => {
        active.getSequences = mock(async () => [sequence, unrelated, extra]);
        return true;
      },
    });
    return true;
  };
  await expect(
    premiere.exportTimelineAudio(ppro, await selectedRequest(ppro), () => true),
  ).rejects.toThrow("uniquely identify");
  expect(active.deleteSequence).not.toHaveBeenCalled();
});

test("selected-layer export preserves the original error if setActiveSequence throws synchronously", async () => {
  const { ppro, active, encoder, getClone } = selectedExportHost();
  encoder.exportSequence.mockImplementation(async () => {
    active.getActiveSequence = mock(async () => getClone());
    throw new Error("Export exploded");
  });
  active.setActiveSequence = mock(() => {
    throw new Error("Host restore threw");
  });
  await expect(
    premiere.exportTimelineAudio(ppro, await selectedRequest(ppro), () => true),
  ).rejects.toThrow("Export exploded");
  expect(active.deleteSequence).not.toHaveBeenCalled();
});

test("exportTimelineAudio rejects invalid scope and importOutputs rejects parent traversals", async () => {
  const { ppro } = exportHost();
  await expect(
    premiere.exportTimelineAudio(ppro, { ...exportRequest, scope: "all" as any }, () => true),
  ).rejects.toThrow("scope");

  const importHost = host();
  for (const path of [
    "/tmp/../Mix/voice.wav",
    "C:\\Mix\\..\\voice.wav",
    "C:\\Mix\\voice.wav:stream",
  ]) {
    await expect(
      premiere.importOutputs(importHost.ppro, { ...request, filePaths: [path] }, () => true),
    ).rejects.toThrow("unsupported");
  }
  await premiere.importOutputs(
    importHost.ppro,
    { ...request, filePaths: ["/tmp/take 10:30/voice.wav"] },
    () => true,
  );
  expect(importHost.active.importFiles).toHaveBeenCalledTimes(1);
});

const selectionWorkflow = () => ({
  request: null,
  workflows: {
    items: [{ id: "sel", name: "Combine selected", selectionOnly: true }],
    busy: false,
    message: "",
  },
});

test("large selections fit the bridge limit on both poll and workflow start", async () => {
  const { ppro, tracks } = selectedExportHost();
  const time = (seconds: number) => ({ seconds, ticks: String(seconds * 254016000000) });
  const items = Array.from({ length: 2500 }, (_, i) => ({
    ...makeTrackItem(i, i + 1, true),
    getStartTime: async () => time(i),
    getEndTime: async () => time(i + 1),
    getProjectItem: async () => ({ getId: () => String(2000 + i) }),
    getInPoint: async () => time(2 * i),
    getOutPoint: async () => time(2 * i + 1),
  }));
  tracks[0]!.getTrackItems = () => items;
  const { controls, requests, timers, hooks } = await panel(ppro, selectionWorkflow);
  await flush();
  await nextPoll(timers);
  const poll = requests.at(-1).body;
  expect(poll.supportsSelectionFingerprint).toBe(true);
  expect(poll.selectionFingerprint).toBeTruthy();
  expect(Buffer.byteLength(JSON.stringify(poll))).toBeLessThan(256 * 1024);

  items.reverse();
  await controls.recipes.children[0].click();
  const start = requests.at(-1);
  expect(start.url).toEndWith("/workflow");
  expect(start.body.selectionFingerprint).toBe(poll.selectionFingerprint);
  expect(Buffer.byteLength(JSON.stringify(start.body))).toBeLessThan(256 * 1024);
  hooks.hide();
});

for (const change of ["sequence", "project"]) {
  test(`a timeline event overtaking a poll after a ${change} switch cannot carry over the old count`, async () => {
    const { ppro, active, sequence, tracks, listeners } = selectedExportHost(true, false);
    const { controls, timers, hooks, requests } = await panel(ppro, selectionWorkflow);
    await flush();
    await runTimer(timers, 70);
    expect(controls.sequence.textContent).toBe("My edit · 1 audio clip selected");
    expect(controls.recipes.children[0].disabled).toBe(false);

    // The polled selection read stalls. A newer timeline event finds no selected audio.
    const pending = Promise.withResolvers<boolean>();
    const selected = mock(() => Promise.resolve(false)).mockImplementationOnce(
      () => pending.promise,
    );
    tracks[0]!.getTrackItems = () => [
      Object.assign(makeTrackItem(0, 4, false), { getIsSelected: selected }),
    ];
    const next = {
      ...sequence,
      name: "Empty edit",
      guid: change === "sequence" ? "other-sequence" : sequence.guid,
    };
    if (change === "project") active.guid = "other-project";
    active.getActiveSequence = async () => next;
    runTimer(timers, 1500);
    await flush();
    expect(selected).toHaveBeenCalledTimes(1);
    expect(controls.sequence.textContent).toBe("Empty edit · Select audio clips");
    expect(controls.recipes.children[0].disabled).toBe(true);
    listeners.get("timeline")!();
    await runTimer(timers, 70);
    await flush();
    expect(selected).toHaveBeenCalledTimes(2);
    pending.resolve(true);
    await flush();
    expect(controls.sequence.textContent).toBe("Empty edit · Select audio clips");
    expect(controls.recipes.children[0].disabled).toBe(true);

    selected.mockResolvedValue(true);
    await nextPoll(timers);
    expect(controls.recipes.children[0].disabled).toBe(false);
    await controls.recipes.children[0].click();
    expect(requests.at(-1).body).toEqual({
      id: "sel",
      projectId: active.guid.toString(),
      sequenceId: next.guid,
      selectionFingerprint: expect.any(String),
    });
    hooks.hide();
  });
}

test("a sequence change during the Start selection check prevents workflow launch", async () => {
  const { ppro, active, sequence, tracks } = selectedExportHost(true, false);
  const { controls, requests, hooks } = await panel(ppro, selectionWorkflow);
  await flush();
  tracks[0]!.getTrackItems = () => {
    active.getActiveSequence = async () => ({ ...sequence, guid: "other-sequence" });
    return [makeTrackItem(0, 4, true)];
  };
  await controls.recipes.children[0].click();
  expect(requests.some((request) => request.url.endsWith("/workflow"))).toBe(false);
  expect(controls.message.textContent).toContain("timeline changed");
  hooks.hide();
});

test("a stale count cannot overwrite a newer timeline selection or cross sequences", async () => {
  const { ppro, active, sequence, tracks, listeners } = selectedExportHost(false, false);

  let resolveFirst!: (selected: boolean) => void;
  let resolveSecond!: (selected: boolean) => void;
  let calls = 0;
  tracks[0]!.getTrackItems = () => [
    Object.assign(makeTrackItem(0, 4, false), {
      getIsSelected: () => {
        calls++;
        if (calls === 1) return Promise.resolve(false); // initial poll
        if (calls === 2)
          return new Promise<boolean>((resolve) => {
            resolveFirst = resolve;
          });
        if (calls === 3)
          return new Promise<boolean>((resolve) => {
            resolveSecond = resolve;
          });
        return Promise.resolve(false);
      },
    }),
  ];
  const { controls, timers, hooks } = await panel(ppro, selectionWorkflow);
  await flush();
  expect(controls.sequence.textContent).toContain("Select audio clips");

  listeners.get("timeline")!();
  await runTimer(timers, 70);
  await flush();
  listeners.get("timeline")!();
  await runTimer(timers, 70);
  await flush();
  resolveSecond(true);
  await flush();
  expect(controls.sequence.textContent).toContain("1 audio clip selected");

  resolveFirst(false);
  await flush();
  expect(controls.sequence.textContent).toContain("1 audio clip selected");

  // Switching sequence before count resolves discards the result.
  active.getActiveSequence = mock(async () => ({ ...sequence, guid: "other-seq" }));
  listeners.get("timeline")!();
  await runTimer(timers, 70);
  await flush();
  expect(controls.sequence.textContent).toContain("1 audio clip selected");
  hooks.hide();
});

test("workflow buttons disable on disconnect and during send, and mixed list shows combined label", async () => {
  const { ppro } = selectedExportHost(true, false);
  let online = true;
  const { controls, timers, hooks } = await panel(ppro, (route) => {
    if (!online) return null;
    if (route === "poll") {
      return {
        request: null,
        workflows: {
          items: [
            { id: "full", name: "Clean full mix" },
            { id: "sel", name: "Combine selected", selectionOnly: true },
          ],
          busy: false,
          message: "",
        },
      };
    }
    return { ok: true };
  });
  await flush();
  expect(controls.sequence.textContent).toBe("My edit · Full mix or selected clips");
  expect(controls.recipes.children[0].disabled).toBe(false);
  expect(controls.recipes.children[1].disabled).toBe(false);

  online = false;
  await nextPoll(timers);
  expect(controls.connection.textContent).toBe("Reconnecting…");
  expect(controls.recipes.children[0].disabled).toBe(true);
  expect(controls.recipes.children[1].disabled).toBe(true);
  hooks.hide();
});

test("workflow buttons disable while send is in flight", async () => {
  const tracks: any[] = [{ getProjectItem: async () => clip("/Edit/voice.wav") }];
  const { ppro, active } = host([clip("/Edit/voice.wav")], tracks);
  ppro.EncoderManager = { getManager: () => ({ exportSequence: mock(async () => true) }) };
  ppro.Constants.TrackItemType = { CLIP: 1 };
  const seq = {
    name: "My edit",
    guid: exportRequest.sequenceId,
    getAudioTrackCount: async () => 1,
    getAudioTrack: async () => ({
      isMuted: async () => false,
      getTrackItems: async () => [],
    }),
    getEndTime: async () => ({ seconds: 20 }),
    getSelection: async () => ({ getTrackItems: async () => tracks }),
  };
  active.getActiveSequence = mock(async () => seq);
  const { controls, timers, hooks } = await panel(ppro, (route) =>
    route === "poll"
      ? {
          request: null,
          workflows: { items: [{ id: "full", name: "Clean" }], busy: false, message: "" },
        }
      : { ok: true, count: 1 },
  );
  await flush();
  await runTimer(timers, 70);
  expect(controls.recipes.children[0].disabled).toBe(false);

  let releaseSend!: () => void;
  ppro.ProjectUtils.getSelection = () =>
    new Promise((resolve) => {
      releaseSend = () => resolve({ getItems: async () => [clip("/Edit/voice.wav")] });
    });
  controls.transcribe.click();
  expect(controls.recipes.children[0].disabled).toBe(true);
  await flush();
  releaseSend();
  await flush();
  expect(controls.recipes.children[0].disabled).toBe(false);
  hooks.hide();
});

test("non-401 HTTP error on /v1/result does not flip connection to Reconnecting", async () => {
  const { ppro } = host();
  let polled = false;
  const { controls, hooks } = await panel(ppro, (route) => {
    if (route === "poll") {
      if (polled) return { request: null };
      polled = true;
      return { request };
    }
    return { status: 500, error: "Server busy." };
  });
  await flush();
  expect(controls.connection.textContent).toBe("Connected");
  expect(controls.message.textContent).toBe("Server busy.");
  hooks.hide();
});

test("selected export rejects a different selection in the same sequence before cloning", async () => {
  const { ppro, sequence, tracks, encoder, getClone } = selectedExportHost(true, false);
  const original = await premiere.getSelectedAudioClips(ppro, sequence as any);
  const selectionFingerprint = premiere.audioSelectionFingerprint(original.audible);
  tracks[0]!.getTrackItems = () => [makeTrackItem(5, 8, true)];
  await expect(
    premiere.exportTimelineAudio(
      ppro,
      {
        ...exportRequest,
        scope: "selected",
        selectionFingerprint,
      },
      () => true,
    ),
  ).rejects.toThrow("selected audio changed");
  expect(encoder.exportSequence).not.toHaveBeenCalled();
  expect(getClone()).toBeNull();
});

test("selection fingerprint includes source identity even when sequence range is unchanged", async () => {
  const { ppro, sequence, tracks } = selectedExportHost(true, false);
  const take = (id: string) =>
    Object.assign(makeTrackItem(0, 4, true), {
      getProjectItem: async () => ({ getId: () => id }),
    });
  tracks[0]!.getTrackItems = () => [take("first")];
  const first = premiere.audioSelectionFingerprint(
    (await premiere.getSelectedAudioClips(ppro, sequence as any)).audible,
  );
  tracks[0]!.getTrackItems = () => [take("second")];
  const second = premiere.audioSelectionFingerprint(
    (await premiere.getSelectedAudioClips(ppro, sequence as any)).audible,
  );
  expect(first).not.toBe(second);
});

test("selected export reports failed clone deletion without discarding rendered media", async () => {
  const { ppro, active, encoder } = selectedExportHost();
  active.deleteSequence.mockResolvedValue(false);
  const warning = await premiere.exportTimelineAudio(ppro, await selectedRequest(ppro), () => true);
  expect(warning).toContain("could not confirm removal");
  expect(encoder.exportSequence).toHaveBeenCalledTimes(1);
});

test("an older desktop cannot request an unverified selected-range export", async () => {
  const { ppro, encoder } = selectedExportHost();
  await expect(
    premiere.exportTimelineAudio(ppro, { ...exportRequest, scope: "selected" }, () => true),
  ).rejects.toThrow("Update the PostKit desktop");
  expect(encoder.exportSequence).not.toHaveBeenCalled();
});
