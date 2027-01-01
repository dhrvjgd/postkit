import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { publishOutput } from "./output.js";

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
  const copy = spyOn(fs, "copyFile");
  link.mockRejectedValueOnce(Object.assign(new Error("cross-device"), { code: "EXDEV" }));
  try {
    expect(await publishOutput(source, output)).toBe(output);
    expect(copy.mock.calls).toHaveLength(1);
    const temp = copy.mock.calls[0]![1];
    expect(temp).not.toBe(output);
    expect(await fs.readFile(output, "utf8")).toBe("finished audio");
    expect(await fs.lstat(temp).catch(() => null)).toBeNull();
  } finally {
    link.mockRestore();
    copy.mockRestore();
  }
});

test("abort after staging leaves no partially published or temporary result", async () => {
  const controller = new AbortController();
  const realCopy = fs.copyFile;
  const link = spyOn(fs, "link").mockRejectedValueOnce(
    Object.assign(new Error("cross-device"), { code: "EXDEV" }),
  );
  const copy = spyOn(fs, "copyFile").mockImplementationOnce(async (...args) => {
    await realCopy(...args);
    controller.abort();
  });
  try {
    await expect(publishOutput(source, output, controller.signal)).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual(["source.wav"]);
  } finally {
    link.mockRestore();
    copy.mockRestore();
  }
});

test("a linkless destination publishes staged media with an exclusive reservation", async () => {
  const link = spyOn(fs, "link").mockRejectedValue(
    Object.assign(new Error("unsupported"), { code: "ENOTSUP" }),
  );
  try {
    await fs.writeFile(output, "existing");
    const path = await publishOutput(source, output);
    expect(path).toBe(join(dir, "result (2).wav"));
    expect(await fs.readFile(output, "utf8")).toBe("existing");
    expect(await fs.readFile(path, "utf8")).toBe("finished audio");
    expect((await fs.readdir(dir)).sort()).toEqual(["result (2).wav", "result.wav", "source.wav"]);
  } finally {
    link.mockRestore();
  }
});
