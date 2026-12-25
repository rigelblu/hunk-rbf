import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceProgram } from "./replace-program";

const dirs: string[] = [];
const unixTest = process.platform === "win32" ? test.skip : test;
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Make a folder with a new build and an installed older program. */
function createTestInstall() {
  const dir = mkdtempSync(join(tmpdir(), "hunk-replace-program-"));
  dirs.push(dir);
  const build = join(dir, "build");
  const installed = join(dir, "hunk");
  writeFileSync(build, "new program");
  writeFileSync(installed, "old program");
  chmodSync(installed, 0o755);
  return { dir, build, installed };
}

unixTest("a program that runs from the old file keeps it while the new one is installed", () => {
  const { dir, build, installed } = createTestInstall();
  const running = openSync(installed, "r");
  try {
    replaceProgram(build, installed);
    expect(readFileSync(running, "utf8")).toBe("old program");
  } finally {
    closeSync(running);
  }
  expect(readFileSync(installed, "utf8")).toBe("new program");
  expect(statSync(installed).mode & 0o777).toBe(0o755);
  expect(readdirSync(dir).sort()).toEqual(["build", "hunk"]);
});

unixTest("a failed copy leaves the old program and nothing beside it", () => {
  const { dir, installed } = createTestInstall();
  expect(() => replaceProgram(join(dir, "missing"), installed)).toThrow("ENOENT");
  expect(readFileSync(installed, "utf8")).toBe("old program");
  expect(readdirSync(dir).sort()).toEqual(["build", "hunk"]);
});

unixTest("a link at the destination stays a link to the replaced program", () => {
  const { dir, build, installed } = createTestInstall();
  const link = join(dir, "link");
  symlinkSync(installed, link);
  replaceProgram(build, link);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readFileSync(installed, "utf8")).toBe("new program");
  // Also when the linked program is gone.
  rmSync(installed);
  replaceProgram(build, link);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readFileSync(installed, "utf8")).toBe("new program");
});

test("the first install needs no older program", () => {
  const { dir, build } = createTestInstall();
  const first = join(dir, "first");
  replaceProgram(build, first);
  expect(readFileSync(first, "utf8")).toBe("new program");
});
