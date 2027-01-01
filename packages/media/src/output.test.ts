import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cleanupAbandonedOutputs, publishOutput, publishOutputGroup } from "./output.js";
import { testCli } from "./test-cli.js";

let dir: string;
let source: string;
let output: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), "postkit-output-test-"));
  source = join(dir, "source.wav");
  output = join(dir, "result.wav");
  await fs.writeFile(source, "finished audio");
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

test("publishes without overwriting and returns the allocated name", async () => {
  await fs.writeFile(output, "existing");
  const path = await publishOutput(source, output);
  expect(path).toBe(join(dir, "result (2).wav"));
  expect(await fs.readFile(output, "utf8")).toBe("existing");
  expect(await fs.readFile(path, "utf8")).toBe("finished audio");
});

test("copies to a private destination-volume file before publishing across volumes", async () => {
  const link = spyOn(fs, "link");
  link.mockRejectedValueOnce(Object.assign(new Error("cross-device"), { code: "EXDEV" }));
  try {
    expect(await publishOutput(source, output)).toBe(output);
    const temp = link.mock.calls[1]![0];
    expect(temp).not.toBe(output);
    expect(temp).not.toBe(source);
    expect(await fs.readFile(output, "utf8")).toBe("finished audio");
    expect(await fs.lstat(temp).catch(() => null)).toBeNull();
  } finally {
    link.mockRestore();
  }
});

test("abort when the private copy starts leaves no partially published or temporary result", async () => {
  const controller = new AbortController();
  const realOpen = fs.open;
  const link = spyOn(fs, "link").mockRejectedValueOnce(
    Object.assign(new Error("cross-device"), { code: "EXDEV" }),
  );
  const open = spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    const handle = await realOpen(...args);
    controller.abort();
    return handle;
  });
  try {
    await expect(publishOutput(source, output, controller.signal)).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual(["source.wav"]);
  } finally {
    link.mockRestore();
    open.mockRestore();
  }
});

test("a linkless drive publishes the finished file without opening its final name for writing", async () => {
  const next = join(dir, "result (2).wav");
  const realOpen = fs.open;
  const opened: string[] = [];
  const open = spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await realOpen(...args);
    if (args[0] === output || args[0] === next) opened.push(args[0]);
    return handle;
  });
  const link = spyOn(fs, "link").mockRejectedValue(
    Object.assign(new Error("unsupported"), { code: "ENOTSUP" }),
  );
  try {
    await fs.writeFile(output, "existing");
    const path = await publishOutput(source, output);
    expect(path).toBe(next);
    expect(opened).toEqual([]);
    expect(await fs.readFile(source, "utf8")).toBe("finished audio");
    expect(await fs.readFile(output, "utf8")).toBe("existing");
    expect(await fs.readFile(path, "utf8")).toBe("finished audio");
    expect((await fs.readdir(dir)).sort()).toEqual(["result (2).wav", "result.wav", "source.wav"]);
  } finally {
    open.mockRestore();
    link.mockRestore();
  }
});

test("concurrent saves to a linkless drive preserve every finished output", async () => {
  const link = spyOn(fs, "link").mockRejectedValue(
    Object.assign(new Error("unsupported"), {
      code: process.platform === "win32" ? "EISDIR" : "ENOTSUP",
    }),
  );
  try {
    const destination = join(dir, "Mélodie 🎧.wav");
    const tracks = ["one", "two", "three", "four"];
    const paths = await Promise.all(
      tracks.map(async (audio) => {
        const input = join(dir, audio + ".wav");
        await fs.writeFile(input, audio);
        return publishOutput(input, destination);
      }),
    );
    expect(new Set(paths).size).toBe(tracks.length);
    expect(paths).toContain(destination);
    expect(await Promise.all(paths.map((path) => fs.readFile(path, "utf8")))).toEqual(tracks);
  } finally {
    link.mockRestore();
  }
});

test("the fallback on drives without exclusive rename cannot overwrite a competing save", async () => {
  const previous = process.env["POSTKIT_RENAME_DIR"];
  await testCli(join(dir, "postkit-rename"), "process.exit(3)");
  const other = join(dir, "other.wav");
  await fs.writeFile(other, "another editor's audio");
  const link = spyOn(fs, "link").mockRejectedValue(
    Object.assign(new Error("unsupported"), { code: "ENOTSUP" }),
  );
  const realStat = fs.lstat;
  let replaced = false;
  const replaceAfterStat = async (...args: Parameters<typeof fs.lstat>) => {
    const info = await realStat(...args);
    if (args[0] === output && !replaced) {
      // Another editor saves to this name immediately after the filesystem read.
      await fs.rename(other, output);
      replaced = true;
    }
    return info;
  };
  const stat = spyOn(fs, "lstat").mockImplementation(replaceAfterStat as typeof fs.lstat);
  try {
    process.env["POSTKIT_RENAME_DIR"] = dir;
    await publishOutputGroup([{ source, output }]);
    expect(replaced).toBe(true);
    expect(await fs.readFile(output, "utf8")).toBe("another editor's audio");
  } finally {
    if (previous === undefined) delete process.env["POSTKIT_RENAME_DIR"];
    else process.env["POSTKIT_RENAME_DIR"] = previous;
    stat.mockRestore();
    link.mockRestore();
  }
}, 30_000);

test("a failed output group rolls back only new files and leaves preexisting results alone", async () => {
  await fs.writeFile(output, "existing");
  await expect(
    publishOutputGroup([
      { source, output },
      { source: join(dir, "missing"), output: join(dir, "second.wav") },
    ]),
  ).rejects.toThrow();
  expect(await fs.readFile(output, "utf8")).toBe("existing");
  expect((await fs.readdir(dir)).sort()).toEqual(["result.wav", "source.wav"]);
});

test("restart removes only abandoned copies that still belong to PostKit", async () => {
  const records = join(dir, "records");
  const crash = async () => {
    // Exit abruptly with an unfinished copy, before the normal finally blocks.
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      import { spyOn } from "bun:test";
      import * as fs from "node:fs/promises";
      import { publishOutput } from ${JSON.stringify(new URL("./output.ts", import.meta.url).href)};
      spyOn(fs, "link").mockRejectedValue(Object.assign(new Error(), { code: "ENOTSUP" }));
      const open = fs.open;
      spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await open(...args);
        handle.writeFile = async () => {
          await handle.write("unfinished");
          process.exit(42);
        };
        return handle;
      });
      await publishOutput(${JSON.stringify(source)}, ${JSON.stringify(output)});
    `,
      ],
      { env: { ...process.env, POSTKIT_PENDING_OUTPUTS: records }, stderr: "inherit" },
    );
    expect(await child.exited).toBe(42);
  };
  await crash();
  await crash();
  const temps = (await fs.readdir(dir)).filter((file) => file.endsWith(".tmp"));
  expect(temps).toHaveLength(2);
  expect(await fs.lstat(output).catch(() => null)).toBeNull();
  const replaced = join(dir, temps[0]!);
  await fs.writeFile(output, "another editor's file");
  await fs.rename(output, replaced);
  await cleanupAbandonedOutputs(records);
  expect(await fs.readFile(replaced, "utf8")).toBe("another editor's file");
  expect(await fs.lstat(join(dir, temps[1]!)).catch(() => null)).toBeNull();
  expect(await fs.readdir(records)).toEqual([]);
});

test("retains the recovery record when temporary cleanup cannot unlink the file", async () => {
  const records = join(dir, "records");
  const previous = process.env["POSTKIT_PENDING_OUTPUTS"];
  const link = spyOn(fs, "link").mockRejectedValue(
    Object.assign(new Error("unsupported"), { code: "ENOTSUP" }),
  );
  const realOpen = fs.open;
  let calls = 0;
  const open = spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    const handle = await realOpen(...args);
    const realStat = handle.stat.bind(handle);
    handle.stat = (async () => {
      if (++calls > 1) throw Object.assign(new Error("stat failed"), { code: "EIO" });
      return realStat();
    }) as typeof handle.stat;
    return handle;
  });
  try {
    process.env["POSTKIT_PENDING_OUTPUTS"] = records;
    await expect(publishOutput(source, output)).rejects.toThrow("stat failed");
    const temps = (await fs.readdir(dir)).filter((file) => file.endsWith(".tmp"));
    expect(temps).toHaveLength(1);
    expect(await fs.readdir(records)).toEqual(temps);
  } finally {
    if (previous === undefined) delete process.env["POSTKIT_PENDING_OUTPUTS"];
    else process.env["POSTKIT_PENDING_OUTPUTS"] = previous;
    open.mockRestore();
    link.mockRestore();
  }
});

test("cancelling after the first publication rolls back the entire new group", async () => {
  const controller = new AbortController();
  const realLink = fs.link;
  const link = spyOn(fs, "link").mockImplementationOnce(async (...args) => {
    await realLink(...args);
    controller.abort();
  });
  try {
    await expect(
      publishOutputGroup(
        [
          { source, output },
          { source, output: join(dir, "second.wav") },
        ],
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual(["source.wav"]);
  } finally {
    link.mockRestore();
  }
});

test("successful group publication preserves existing names and publishes every new output", async () => {
  await fs.writeFile(output, "existing");
  const second = join(dir, "second.wav");
  expect(
    await publishOutputGroup([
      { source, output },
      { source, output: second },
    ]),
  ).toEqual([join(dir, "result (2).wav"), second]);
  expect(await fs.readFile(output, "utf8")).toBe("existing");
  expect(await fs.readFile(second, "utf8")).toBe("finished audio");
});
