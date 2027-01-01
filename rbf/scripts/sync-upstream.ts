#!/usr/bin/env bun

/**
 * Takes upstream into the fork one upstream change at a time, and stops where a person or an agent
 * has to decide.
 *
 * `start` opens a part. `next` merges changes until one collides or fails a check, and writes a
 * packet about it. The builder edits files and writes a note; `next` then checks, records the step
 * and goes on. `serve` does the same for a builder in a sandbox that can't run jj. `main` takes our
 * own new commits in, and `land` makes the finished part one merge commit, so git keeps upstream's
 * commits. Run it in a copy of the repository made for the sync: every step is a jj operation.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  compareTests,
  indexTests,
  isTestFile,
  listTests,
  type ListedTest,
  type TestFinding,
} from "./sync-upstream/testList";

const USAGE = `Usage: bun rbf/scripts/sync-upstream.ts <command> [--root <copy of the repository>]

  start <part> --from <upstream commit we have> --to <upstream commit> --ledger <folder>
  status   which change we're at, and what's left
  next     check and record the open step, then merge on to the next collision
  check    run the checks on the open step; records nothing
  serve    answer .sync/check for a builder in a sandbox, until stopped
  suite    run the whole unit suite on the last recorded step
  main <commit>   take our own new main commits in as a step
  land <commit>   make the finished part one merge commit on that main

SYNC_BUNS names a folder with one folder per Bun version, for when upstream moves the pin.`;

const TEST_LIMIT_MS = 120_000;

interface Part {
  part: string;
  from: string;
  to: string;
  own: string;
  ledger: string;
}

interface Finished {
  code: number;
  out: string;
}

const argv = process.argv.slice(2);

/** Reads one `--name value` option and takes it out of the arguments. */
function option(name: string) {
  const at = argv.indexOf(`--${name}`);
  return at < 0 ? undefined : argv.splice(at, 2)[1];
}

const root = resolve(option("root") ?? ".");
const sync = join(root, ".sync");
const files = {
  part: join(sync, "part.json"),
  packet: join(sync, "step.md"),
  note: join(sync, "note.md"),
  upstreamDiff: join(sync, "upstream.diff"),
  request: join(sync, "request"),
  answer: join(sync, "answer"),
  lock: join(sync, "lock"),
};

/** Stops with a message a person can act on. */
function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** Runs a command in the copy and returns its output. */
function run(command: string[], allowFailure = false): Finished {
  const done = Bun.spawnSync(command, { cwd: root, stdout: "pipe", stderr: "pipe" });
  const out = done.stdout.toString();
  if (done.exitCode !== 0 && !allowFailure) fail(`${command.join(" ")}\n${out}${done.stderr}`);
  return { code: done.exitCode, out };
}
const git = (...args: string[]) => run(["git", ...args]).out.trim();
const jj = (...args: string[]) => run(["jj", "--no-pager", ...args]).out.trim();
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const lines = (text: string) => text.split("\n").filter(Boolean);

const commitOf = (revision: string) => jj("log", "--no-graph", "-r", revision, "-T", "commit_id");
const previousStep = () => commitOf("first_parent(@)");

function part(): Part {
  if (!existsSync(files.part)) fail("No part is open. Run `start` first.");
  return JSON.parse(read(files.part)) as Part;
}

const ledgerFile = (name: string, extension: string) =>
  join(part().ledger, `${name}-${part().part}.${extension}`);
const ledger = () => lines(read(ledgerFile("ledger", "tsv"))).map((line) => line.split("\t"));
const changes = () => lines(git("rev-list", "--reverse", `${part().from}..${part().to}`));
const recorded = () => ledger().filter(([number]) => number !== "main").length;
const isOpen = () => existsSync(files.packet);
const title = (commit: string) => git("log", "-1", "--format=%s", commit);

/** Keeps our own settings, and the person's, out of every test. */
function testEnvironment() {
  const home = mkdtempSync(join(tmpdir(), "hunk-sync-home-"));
  const kept = Object.entries(process.env).filter(([name]) => !/^(GIT|JJ|HUNK|XDG)_/.test(name));
  return { ...Object.fromEntries(kept), HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
}

/** Finds the Bun this tree pins, because upstream moves the pin partway. */
function bun() {
  const pinned = /"packageManager": "bun@([^"]+)"/.exec(
    read(join(root, "packages/hunk/package.json")),
  )?.[1];
  if (!pinned) fail("packages/hunk/package.json pins no Bun.");
  const kept = join(process.env.SYNC_BUNS ?? "", pinned, "bun");
  if (process.env.SYNC_BUNS && existsSync(kept)) return kept;
  if (Bun.version === pinned) return process.execPath;
  return fail(`This step needs Bun ${pinned}. Put it in $SYNC_BUNS/${pinned}/bun.`);
}

/** Collects what a process prints, readable before its output has ended. */
function collectOutput(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => {
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  })();
  return { done, text: () => text };
}

/** Runs a check with the pinned Bun first on the path, and stops it at its limit. */
async function runCheck(args: string[], limit = 600_000) {
  const environment = testEnvironment();
  const binary = bun();
  const child = Bun.spawn([binary, ...args], {
    cwd: root,
    env: { ...environment, PATH: `${join(binary, "..")}:${process.env.PATH}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  let cutOff = false;
  const timer = setTimeout(() => {
    cutOff = true;
    child.kill("SIGKILL");
  }, limit);
  const printed = [collectOutput(child.stdout), collectOutput(child.stderr)];
  const code = await child.exited;
  // A server that a test left behind holds the output open, so don't wait for its end.
  await Promise.race([Promise.all(printed.map((each) => each.done)), Bun.sleep(5_000)]);
  const [out, error] = printed.map((each) => each.text());
  clearTimeout(timer);
  rmSync(environment.HOME, { recursive: true, force: true });
  return { code, out: `${out}${error}`, cutOff };
}

function conflictedFiles() {
  if (jj("log", "--no-graph", "-r", "@", "-T", 'if(conflict, "yes")') !== "yes") return [];
  return lines(jj("resolve", "--list")).map((line) => line.replace(/\s+\d+-sided conflict.*$/, ""));
}

const changedFiles = () => lines(jj("diff", "--name-only", "--from", previousStep(), "--to", "@"));

/** Lists every test a commit holds, reading all its test files in one git call. */
function testsAt(commit: string) {
  const entries = lines(git("ls-tree", "-r", commit))
    .map((line) => /^\d+ blob (\w+)\t(.+)$/.exec(line))
    .filter((match) => match !== null && isTestFile(match[2]!))
    .map((match) => ({ blob: match![1]!, path: match![2]! }));
  const batch = Bun.spawnSync(["git", "cat-file", "--batch"], {
    cwd: root,
    stdin: Buffer.from(entries.map((entry) => `${entry.blob}\n`).join("")),
    maxBuffer: 1 << 30,
  }).stdout;
  const tests: ListedTest[] = [];
  let offset = 0;
  for (const { path } of entries) {
    const headerEnd = batch.indexOf(10, offset);
    const size = Number(batch.subarray(offset, headerEnd).toString().split(" ")[2]);
    const source = batch.subarray(headerEnd + 1, headerEnd + 1 + size).toString();
    tests.push(...listTests(path, source));
    offset = headerEnd + size + 2;
  }
  return indexTests(tests);
}

/** Lists the tests in the working files. */
function testsNow() {
  const paths = lines(jj("file", "list")).filter((path) => isTestFile(path));
  return indexTests(paths.flatMap((path) => listTests(path, read(join(root, path)))));
}

/** Makes the list of tests the fork added or changed, against the upstream commit the part began at. */
function listOurs(own: string) {
  const upstream = testsAt(part().from);
  const ours = [...testsAt(own)].filter(([key, test]) => upstream.get(key)?.hash !== test.hash);
  const rows = ours.map(([key, test]) => `${key.replace(/\s+/g, " ")}\t${test.hash}`);
  writeFileSync(ledgerFile("fork-tests", "tsv"), `${rows.join("\n")}\n`);
  writeFileSync(
    ledgerFile("fork-tests", "json"),
    JSON.stringify(ours.map(([key, test]) => [key, test.hash])),
  );
  return ours.length;
}

const ourTests = () =>
  new Map(JSON.parse(read(ledgerFile("fork-tests", "json"))) as [string, string][]);
const settledTests = () =>
  new Map(JSON.parse(read(ledgerFile("settled-tests", "json")) || "[]") as [string, string][]);

/** Compares both sides' tests with the files as they are now. */
function testFindings(reached: string) {
  return compareTests(testsNow(), ourTests(), testsAt(reached), settledTests());
}

const noted = (finding: TestFinding, note: string) => note.includes(finding.name);

/** Finds the fork features that own the lines our side has in each conflict. */
function owners(paths: string[]) {
  const before = previousStep();
  const found = new Map<string, string>();
  for (const path of paths) {
    const ours = run(["git", "show", `${before}:${path}`], true).out;
    const marked = read(join(root, path));
    for (const match of marked.matchAll(/^<{7}.*\n([\s\S]*?)^\|{7}/gm)) {
      const at = match[1] ? ours.indexOf(match[1]) : -1;
      if (at < 0) continue;
      const first = ours.slice(0, at).split("\n").length;
      const last = first + match[1]!.trimEnd().split("\n").length - 1;
      const blame = run(["git", "blame", "-s", "-L", `${first},${last}`, before, "--", path], true);
      for (const line of lines(blame.out)) {
        const commit = line.split(" ")[0]!.replace("^", "");
        const subject = title(commit);
        if (/#hk-\d/.test(subject)) found.set(commit, subject);
      }
    }
  }
  return found;
}

/** Picks the tests beside the changed files, then those of the features in the conflict. */
function testsFor(paths: string[], featureCommits: string[]) {
  const unit = (path: string) =>
    isTestFile(path) && !path.startsWith("test/") && existsSync(join(root, path));
  const beside = paths.flatMap((path) =>
    isTestFile(path)
      ? [path]
      : [path.replace(/\.tsx?$/, ".test.ts"), path.replace(/\.tsx?$/, ".test.tsx")],
  );
  const own = [...new Set(beside)].filter(unit);
  const feature = featureCommits.flatMap((commit) =>
    lines(git("show", "--first-parent", "--name-only", "--format=", commit)),
  );
  return {
    own,
    feature: [...new Set(feature)].filter((path) => unit(path) && !own.includes(path)),
  };
}

/** Runs test files together, and each red one again alone before calling it red. */
async function runTests(paths: string[], limit: number) {
  if (paths.length === 0) return { red: [] as string[], notRun: [] as string[] };
  const args = (list: string[]) => ["test", "--timeout=30000", ...list.map((path) => `./${path}`)];
  const all = await runCheck(args(paths), limit);
  const notRun = all.cutOff ? paths.filter((path) => !all.out.includes(`${path}:`)) : [];
  if (all.code === 0) return { red: [], notRun };
  const red: string[] = [];
  for (const path of paths.filter((entry) => !notRun.includes(entry))) {
    const section = all.out.split(`\n${path}:\n`)[1]?.split(/\n\S+\.test\.tsx?:\n/)[0] ?? "";
    if (!all.cutOff && !/\(fail\)|error:/.test(section)) continue;
    if (all.cutOff && !section.includes("(fail)")) continue;
    const alone = await runCheck(args([path]), limit);
    if (alone.code !== 0) red.push(`${path}\n${failureLines(alone.out)}`);
  }
  if (red.length === 0 && !all.cutOff && !/\(fail\)/.test(all.out)) {
    red.push(
      `The test run failed before a test did:\n${all.out.split("\n").slice(-15).join("\n")}`,
    );
  }
  return { red, notRun };
}

/** Keeps the lines of a red test run that say what failed. */
function failureLines(out: string) {
  const useful = out.split("\n").filter((line) => /\(fail\)|error:|Expected|Received/.test(line));
  return useful.slice(0, 24).join("\n");
}

interface CheckResult {
  failures: string[];
  notRun: string[];
}

/** Checks the open step: conflicts, types, boundaries, lint, both test lists, and its tests. */
async function check(featureCommits: string[]): Promise<CheckResult> {
  const conflicts = conflictedFiles();
  if (conflicts.length) {
    return { failures: [`Conflict markers are left in:\n${conflicts.join("\n")}`], notRun: [] };
  }
  const changed = changedFiles();
  if (changed.includes("bun.lock")) {
    const install = await runCheck(["install", "--frozen-lockfile"]);
    if (install.code !== 0) return { failures: [`bun install:\n${install.out}`], notRun: [] };
  }

  const failures: string[] = [];
  const statics = { typecheck: "Types", "deps:check": "Module boundaries", lint: "Lint" };
  await Promise.all(
    Object.entries(statics).map(async ([script, name]) => {
      const result = await runCheck(["run", script]);
      if (result.code === 0) return;
      const said = lines(result.out).filter((line) => !line.startsWith("$ "));
      failures.push(`${name}:\n${said.slice(0, 60).join("\n")}`);
    }),
  );

  const reached = changes()[recorded()]!;
  const note = read(files.note);
  const unexplained = testFindings(reached).filter((finding) => !noted(finding, note));
  if (unexplained.length) {
    const rows = unexplained.map(
      ({ side, key, hash }) => `- ${side}, ${hash === "gone" ? "gone" : "changed"}: ${key}`,
    );
    failures.push(
      `Tests that left or changed with no line in .sync/note.md. Put each back, or name it there with why:\n${rows.join("\n")}`,
    );
  }
  if (/\bASK\b/.test(note)) failures.push("The note has an ASK. It waits for an answer.");
  if (failures.length) return { failures, notRun: [] };

  const wanted = testsFor(changed, featureCommits);
  const started = Date.now();
  const own = await runTests(wanted.own, TEST_LIMIT_MS);
  const left = Math.max(TEST_LIMIT_MS - (Date.now() - started), 0);
  const feature =
    left > 5_000 ? await runTests(wanted.feature, left) : { red: [], notRun: wanted.feature };
  for (const red of [...own.red, ...feature.red]) failures.push(`Tests:\n${red}`);
  return { failures, notRun: [...own.notRun, ...feature.notRun] };
}

/** Writes what the builder reads for one step. */
function writePacket(number: number, commit: string, why: string[], featureOwners: string[]) {
  const before = `${commit}^`;
  const conflicts = conflictedFiles();
  const ours = ourTests();
  const upstreamBefore = testsAt(before);
  const both = [...testsAt(commit)].filter(
    ([key, test]) => ours.has(key) && upstreamBefore.get(key)?.hash !== test.hash,
  );
  const places = conflicts.map((path) => {
    const at = read(join(root, path))
      .split("\n")
      .flatMap((line, index) => (line.startsWith("<<<<<<<") ? [index + 1] : []));
    return `- ${path}: ${at.length ? `line ${at.join(", ")}` : "one side deleted it"}`;
  });
  const section = (name: string, body: string[]) => (body.length ? [`\n## ${name}`, ...body] : []);
  const changeset = git("show", "--format=", commit, "--", ".changeset", ":!.changeset/*.json");
  const message = lines(changeset)
    .filter((line) => /^\+[^+]/.test(line) && !/^\+(---|")/.test(line))
    .map((line) => line.slice(1));
  writeFileSync(
    files.upstreamDiff,
    git("diff", before, commit, "--", ".", ":!*.snap", ":!website/public", ":!bun.lock"),
  );
  writeFileSync(
    files.packet,
    [
      `# Upstream change ${number} of ${changes().length}: ${title(commit)}`,
      ...section("What upstream says it does", message),
      ...section("Conflicts to settle", places),
      ...section("What the checks say", why),
      ...section("Our features in these places", featureOwners),
      ...section(
        "Tests both sides changed. Ours stay, and upstream's new expectations come in beside them",
        both.map(([key]) => `- ${key}`),
      ),
      ...section("Upstream's own diff", [".sync/upstream.diff"]),
      "",
    ].join("\n"),
  );
}

/** Records the open step, and settles the tests its note explains. */
function record(how: string, notRun: string[]) {
  const number = recorded() + 1;
  const commit = changes()[number - 1]!;
  const note = read(files.note);
  const settled = settledTests();
  for (const finding of testFindings(commit)) {
    if (noted(finding, note)) settled.set(finding.key, finding.hash);
  }
  writeFileSync(ledgerFile("settled-tests", "json"), JSON.stringify([...settled], null, 1));
  jj("describe", "-m", `sync ${number}: ${title(commit)}`);
  const row = [number, commit, title(commit), how, note, notRun.join(" ")];
  appendFileSync(
    ledgerFile("ledger", "tsv"),
    `${row.map((cell) => String(cell).replace(/\s+/g, " ").trim()).join("\t")}\n`,
  );
  for (const path of [files.packet, files.note, files.upstreamDiff]) rmSync(path, { force: true });
}

const openOwners = join(sync, "owners.json");

/** Merges on until a change needs the builder. Returns what to tell them. */
async function next(say: (line: string) => void): Promise<{ stopped: boolean; message: string }> {
  if (isOpen()) {
    const saved = JSON.parse(read(openOwners) || '{"how":"settled","commits":[]}');
    const result = await check(saved.commits);
    if (result.failures.length) {
      return { stopped: true, message: `NOT YET\n\n${result.failures.join("\n\n")}` };
    }
    if (!read(files.note).trim()) {
      return {
        stopped: true,
        message: "NOT YET\n\nWrite .sync/note.md: what you kept, per place.",
      };
    }
    record(saved.how, result.notRun);
    say(`${saved.how} ${recorded()}`);
  }
  const all = changes();
  while (recorded() < all.length) {
    const number = recorded() + 1;
    const commit = all[number - 1]!;
    jj("new", number === 1 ? part().own : "@", commit, "-m", `sync ${number}, open`);
    const conflicts = conflictedFiles();
    const owned = owners(conflicts);
    const result = conflicts.length ? undefined : await check([]);
    if (!result || result.failures.length) {
      const how = conflicts.length ? "settled" : "repaired";
      writeFileSync(openOwners, JSON.stringify({ how, commits: [...owned.keys()] }));
      writePacket(number, commit, result?.failures ?? [], [...new Set(owned.values())]);
      return { stopped: true, message: `NEXT\n\n${read(files.packet)}` };
    }
    record("clean", result.notRun);
    say(`clean ${number} ${title(commit)}`);
  }
  return { stopped: false, message: "PART DONE. No change is left." };
}

/** Keeps two runs from merging at once. */
function lock() {
  if (existsSync(files.lock)) {
    const pid = Number(read(files.lock));
    if (run(["kill", "-0", String(pid)], true).code === 0) fail(`Another run holds it: ${pid}`);
  }
  writeFileSync(files.lock, String(process.pid));
  process.on("exit", () => rmSync(files.lock, { force: true }));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(130));
}

/** Answers one `.sync/check` after another, for a builder who can't run jj. */
async function serve() {
  lock();
  writeFileSync(
    join(sync, "check"),
    [
      "#!/bin/sh",
      "# Asks the sync to check this step and prints its answer. Waits while the next one is made.",
      'cd "$(dirname "$0")" || exit 1',
      "rm -f answer; : > request",
      "while [ ! -f answer ]; do sleep 1; done",
      "cat answer",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  console.log("serving");
  for (;;) {
    if (existsSync(files.request)) {
      rmSync(files.request);
      const started = Date.now();
      const { message } = await next((line) => console.log(line));
      writeFileSync(`${files.answer}.part`, `${message}\n`);
      renameSync(`${files.answer}.part`, files.answer);
      console.log(
        `answered ${message.split("\n")[0]} at change ${recorded()} after ${Math.round((Date.now() - started) / 1000)} s`,
      );
    }
    await Bun.sleep(300);
  }
}

/** Opens a part on the current main, with the lists both sides are held to. */
function start(name: string) {
  const options = { from: option("from"), to: option("to"), ledger: option("ledger") };
  if (!name || !options.from || !options.to || !options.ledger) fail(USAGE);
  if (existsSync(files.part)) fail(`Part ${part().part} is open already.`);
  mkdirSync(sync, { recursive: true });
  mkdirSync(options.ledger, { recursive: true });
  const opened: Part = {
    part: name,
    from: git("rev-parse", `${options.from}^{commit}`),
    to: git("rev-parse", `${options.to}^{commit}`),
    own: commitOf("@-"),
    ledger: resolve(options.ledger),
  };
  writeFileSync(files.part, JSON.stringify(opened, null, 2));
  const count = listOurs(opened.own);
  const settled = new Map<string, string>();
  const own = testsAt(opened.own);
  for (const key of testsAt(opened.from).keys()) if (!own.has(key)) settled.set(key, "gone");
  writeFileSync(ledgerFile("settled-tests", "json"), JSON.stringify([...settled], null, 1));
  console.log(
    `Part ${name}: ${changes().length} changes. ${count} tests are ours. ${settled.size} of upstream's were gone before.`,
  );
}

/** Takes our own new commits in as one more step. */
async function takeMain(revision: string) {
  if (isOpen()) fail("A step is open. Settle it first.");
  const commit = git("rev-parse", `${revision}^{commit}`);
  const step = commitOf("@");
  jj("new", step, commit, "-m", "sync: our own new commits");
  const conflicts = conflictedFiles();
  if (conflicts.length) {
    jj("abandon", "@");
    jj("edit", step);
    fail(`Our own commits collide, and nothing was taken in:\n${conflicts.join("\n")}`);
  }
  listOurs(commit);
  const row = ["main", commit, "our own new commits", "clean", "", ""];
  appendFileSync(ledgerFile("ledger", "tsv"), `${row.join("\t")}\n`);
  console.log("Taken in. Run `suite` before the next step.");
}

/** Makes the finished part one merge commit, unless it would undo commits on main. */
function land(revision: string) {
  if (isOpen() || recorded() < changes().length) fail("The part isn't finished.");
  const main = git("rev-parse", `${revision}^{commit}`);
  const last = commitOf("@");
  if (conflictedFiles().length) fail("The last step holds conflicts.");
  if (run(["git", "merge-base", "--is-ancestor", main, last], true).code !== 0) {
    fail("main has commits the steps don't hold. Run `main` first, or landing undoes them.");
  }
  const message = `feat: take upstream Hunk up to ${title(part().to)}`;
  const tree = git("rev-parse", `${last}^{tree}`);
  console.log(git("commit-tree", tree, "-p", main, "-p", part().to, "-m", message));
}

const [command, argument = ""] = argv;
switch (command) {
  case "start":
    start(argument);
    break;
  case "status":
    console.log(
      `Part ${part().part}: change ${recorded()} of ${changes().length}${isOpen() ? `, ${recorded() + 1} open` : ""}`,
    );
    break;
  case "check": {
    const { failures, notRun } = await check([]);
    console.log(failures.join("\n\n") || `green${notRun.length ? `, not run: ${notRun}` : ""}`);
    process.exit(failures.length ? 1 : 0);
  }
  case "next": {
    lock();
    const { stopped, message } = await next((line) => console.log(line));
    console.log(message);
    process.exit(stopped ? 3 : 0);
  }
  case "serve":
    await serve();
    break;
  case "suite": {
    const result = await runCheck(["run", "test"], 3_600_000);
    console.log(result.code ? failureLines(result.out) : "green");
    process.exit(result.code);
  }
  case "main":
    await takeMain(argument);
    break;
  case "land":
    land(argument);
    break;
  default:
    fail(USAGE);
}
