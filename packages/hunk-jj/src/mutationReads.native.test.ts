/**
 * Pins what a history operation says and does when reads that run together disagree, fail or stop.
 *
 * Reads share a step to save time, and each answer still has to be judged as if it had been asked
 * alone. These cases put a `jj` of their own between Hunk and JJ, so that one chosen read is slow,
 * fails, or finds the repository changed.
 */
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationRevisionRef,
} from "hunkdiff/extension";
import { createJjEditTestRepo, EDIT_TEST_ROWS } from "../../../test/helpers/jjEditTestRepo";
import { createJjMutationCapability } from "./mutationRunner";

setDefaultTimeout(60_000);
// The stand-in is a script with a shebang line, which Windows can't start.
const readsTest = Bun.which("jj") && process.platform !== "win32" ? test : test.skip;
const CHANGED_REASON =
  "A chosen revision changed after history was loaded. Refresh history, then try again.";
const UNKNOWN_COMMIT = "1234567890".repeat(4);

const repos: Array<ReturnType<typeof createJjEditTestRepo>> = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

/**
 * Create the shared repository with a `jj` that runs `rule` before each command.
 *
 * The rule sees `args`, `has(flag)` to ask for a flag file, `set(flag)` to leave one, `fail(text)`
 * to end like a failed command, and `hang()` to never answer.
 */
function createReadsTestRepo(rule = "") {
  const repo = createJjEditTestRepo();
  repos.push(repo);
  const log = join(repo.root, "calls.jsonl");
  const flag = (name: string) => join(repo.root, `flag-${name}`);
  const jjExecutable = join(repo.root, "jj-reads");
  writeFileSync(log, "");
  writeFileSync(
    jjExecutable,
    `#!${process.execPath}
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, args }) + "\\n");
const flagFile = (name) => ${JSON.stringify(join(repo.root, "flag-"))} + name;
const has = (name) => existsSync(flagFile(name));
const set = (name) => writeFileSync(flagFile(name), "");
const fail = (text) => { process.stderr.write(text + "\\n"); process.exit(1); };
const hang = () => new Promise(() => setInterval(() => {}, 1000));
const real = (...command) => Bun.spawnSync(["jj", ...command], { stdin: "ignore" });
${rule}
const child = Bun.spawn(["jj", ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
`,
  );
  chmodSync(jjExecutable, 0o755);
  const capability = createJjMutationCapability({ env: repo.env, jjExecutable });
  const calls = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { pid: number; args: string[] });
  return {
    ...repo,
    calls,
    set: (name: string) => writeFileSync(flag(name), ""),
    has: (name: string) => existsSync(flag(name)),
    prepare: (request: ExtensionVcsMutationRequest, signal?: AbortSignal) =>
      capability.prepare(request, { cwd: repo.dir, signal }),
    /** The processes of this repository's calls that haven't ended. */
    running: () =>
      calls().filter(({ pid }) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      }),
    /** Prepare one operation, let `meanwhile` happen, then confirm it. */
    async confirm(request: ExtensionVcsMutationRequest, meanwhile = () => {}) {
      const preparation = await capability.prepare(request, { cwd: repo.dir });
      if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
      meanwhile();
      writeFileSync(flag("applying"), "");
      return capability.apply(
        preparation.prepared.handleId,
        {
          signal: new AbortController().signal,
          async run(invocation) {
            const child = Bun.spawnSync(["jj", ...invocation.args], {
              cwd: invocation.cwd,
              env: { ...repo.env, JJ_EDITOR: "true" },
              stdin: "ignore",
            });
            writeFileSync(flag("ran"), "");
            return {
              started: true,
              exitCode: child.exitCode,
              signal: null,
              wasInterrupted: false,
              terminal: invocation.terminal,
              terminalRestored: true,
              text: `${child.stderr}${child.stdout}`.trim(),
            };
          },
        },
        { cwd: repo.dir },
      );
    },
    async run(request: ExtensionVcsMutationRequest) {
      const result = await this.confirm(request);
      if (result.kind !== "ran") throw new Error(JSON.stringify(result));
      return result;
    },
  };
}

/** Rebase several revisions onto the report row. */
function rebaseTestRequest(
  repo: ReturnType<typeof createReadsTestRepo>,
  sources: ExtensionVcsMutationRevisionRef[],
): ExtensionVcsMutationRequest {
  const [first, ...rest] = sources;
  return {
    kind: "rebase",
    sources: [first!, ...rest],
    destination: repo.ref(repo.named(EDIT_TEST_ROWS.report)),
    placement: "onto",
  };
}

/** Add small revisions on the first row, and leave `@` elsewhere. */
function addTestRevisions(repo: ReturnType<typeof createReadsTestRepo>, names: string[]) {
  const refs = names.map((name) => {
    repo.jj("new", repo.named(EDIT_TEST_ROWS.parse), "-m", name);
    return repo.ref("@");
  });
  repo.jj("new", repo.named(EDIT_TEST_ROWS.report));
  return refs;
}

describe("one question for all chosen revisions", () => {
  readsTest("refuses when one of them is gone from history or unknown to JJ", async () => {
    const repo = createReadsTestRepo();
    const [first, second, third] = addTestRevisions(repo, ["first", "second", "third"]);
    repo.jj("abandon", `commit_id(${second!.revisionId})`);
    expect(await repo.prepare(rebaseTestRequest(repo, [first!, second!, third!]))).toMatchObject({
      kind: "refused",
      reason: CHANGED_REASON,
    });
    // Text that isn't a commit id never reaches JJ, not even in the question about what moves along.
    const calls = repo.calls().length;
    const text = { revisionId: "all()", logicalId: third!.logicalId };
    expect(
      await repo.prepare({
        ...rebaseTestRequest(repo, [text]),
        scope: "descendants",
      } as ExtensionVcsMutationRequest),
    ).toMatchObject({ kind: "refused", reason: CHANGED_REASON });
    expect(
      repo
        .calls()
        .slice(calls)
        .filter(({ args }) => args.some((arg) => arg.includes("all()"))),
    ).toEqual([]);
    const unknown = { revisionId: UNKNOWN_COMMIT, logicalId: third!.logicalId };
    expect(await repo.prepare(rebaseTestRequest(repo, [first!, unknown]))).toMatchObject({
      kind: "refused",
      reason: CHANGED_REASON,
    });
  });

  readsTest("moves exactly the chosen version of a divergent change", async () => {
    const repo = createReadsTestRepo();
    const [plain, chosen] = addTestRevisions(repo, ["plain", "chosen version"]);
    const operation = repo.jj("op", "log", "--no-graph", "-n", "1", "-T", "id").trim();
    repo.jj("describe", "-r", `commit_id(${chosen!.revisionId})`, "-m", "other version");
    repo.jj(
      "--at-op",
      operation,
      "describe",
      "-r",
      `commit_id(${chosen!.revisionId})`,
      "-m",
      "chosen version, again",
    );
    const version = repo.ref(repo.named("chosen version, again"));
    const other = repo.ref(repo.named("other version"));
    expect(version.logicalId).toBe(other.logicalId);

    const result = await repo.run(rebaseTestRequest(repo, [plain!, version]));

    expect(result.verdict.outcome).toBe("completed");
    const parent = (subject: string) =>
      repo.template(repo.named(subject), "parents.map(|p| p.description().first_line())");
    expect(parent("plain")).toBe(EDIT_TEST_ROWS.report);
    expect(parent("chosen version, again")).toBe(EDIT_TEST_ROWS.report);
    expect(repo.ref(repo.named("other version"))).toEqual(other);
  });

  readsTest(
    "tells more than a hundred addresses apart, whatever the descriptions hold",
    async () => {
      const repo = createReadsTestRepo();
      const names = Array.from({ length: 55 }, (_, index) => `1 0 {"c":"${index}"}\n\nmore text`);
      const refs = addTestRevisions(repo, names);
      const preparation = await repo.prepare(rebaseTestRequest(repo, refs));
      if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
      const { revisions } = preparation.prepared.facts;
      expect(revisions.map(({ revisionId, logicalId }) => ({ revisionId, logicalId }))).toEqual([
        ...refs,
        repo.ref(repo.named(EDIT_TEST_ROWS.report)),
      ]);
      expect(revisions.slice(0, -1).map(({ description }) => description.trimEnd())).toEqual(names);
      // Two questions hold them all: 56 revisions have 112 addresses.
      expect(repo.calls().filter(({ args }) => args.at(-1)!.includes("contained_in"))).toHaveLength(
        2,
      );
    },
  );

  readsTest("asks for an address by itself when the request can't name its change", async () => {
    const repo = createReadsTestRepo();
    const source = repo.ref(repo.named(EDIT_TEST_ROWS.validate));
    const wrong = repo.ref(repo.named(EDIT_TEST_ROWS.report)).logicalId;
    const address = `change_id(${source.logicalId})`;
    const asksAlone = () => repo.calls().filter(({ args }) => args.includes(address)).length;

    const expected = await repo.prepare({ kind: "edit", source });
    expect(expected.kind).toBe("ready");
    // The dry run names the revision by its address, too.
    expect(asksAlone()).toBe(1);
    for (const logicalId of [undefined, wrong]) {
      const before = asksAlone();
      const preparation = await repo.prepare({
        kind: "edit",
        source: { revisionId: source.revisionId, ...(logicalId ? { logicalId } : {}) },
      });
      if (preparation.kind !== "ready" || expected.kind !== "ready")
        throw new Error(JSON.stringify(preparation));
      expect(preparation.prepared.facts.revisions).toEqual(expected.prepared.facts.revisions);
      expect(asksAlone() - before).toBe(2);
    }
  });
});

describe("settings that change what an address names", () => {
  // An operation never changes, but the settings that give `change_id()` its meaning can.
  const redefine = (repo: ReturnType<typeof createReadsTestRepo>) =>
    repo.jj(
      "config",
      "set",
      "--repo",
      'revset-aliases."change_id(x)"',
      repo.named(EDIT_TEST_ROWS.conflicted),
    );

  readsTest("never runs on another revision when they change after the preview", async () => {
    for (const kind of ["edit", "abandon"] as const) {
      const repo = createReadsTestRepo();
      const source = repo.ref(repo.named(EDIT_TEST_ROWS.validate));
      const operations = repo.operations();
      const result = await repo.confirm(
        kind === "edit" ? { kind, source } : { kind, sources: [source] },
        () => void redefine(repo),
      );
      expect(result).toMatchObject({ kind: "not-run", reason: "changed" });
      expect(repo.has("ran")).toBe(false);
      expect(repo.operations()).toEqual(operations);
    }
  });

  readsTest("refuses before the preview when they already name another one", async () => {
    const repo = createReadsTestRepo();
    const source = repo.ref(repo.named(EDIT_TEST_ROWS.validate));
    const report = repo.ref(repo.named(EDIT_TEST_ROWS.report));
    redefine(repo);
    for (const request of [
      { kind: "split", source },
      { kind: "edit", source },
      { kind: "abandon", sources: [source] },
      { kind: "squash", sources: [report], destination: source },
    ] satisfies ExtensionVcsMutationRequest[])
      expect(await repo.prepare(request)).toMatchObject({
        kind: "refused",
        reason:
          "JJ does not resolve a chosen revision to the one history showed. Refresh history, then try again.",
      });
  });
});

describe("one failed read beside others", () => {
  readsTest("leaves a finished operation as it is when the files can't be checked", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    for (const kind of ["squash", "abandon"] as const) {
      const repo = createReadsTestRepo(`if (has("ran") && args.includes("status")) await hang();`);
      const report = repo.ref(repo.named(EDIT_TEST_ROWS.report));
      const limit = spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(4_000));
      try {
        const result = await repo.run(
          kind === "squash"
            ? {
                kind,
                sources: [report],
                destination: repo.ref(repo.named(EDIT_TEST_ROWS.validate)),
              }
            : { kind, sources: [report] },
        );
        expect(result).toMatchObject({
          change: { kind: "read" },
          verdict: {
            outcome: "completed",
            headline: `1 revision was ${kind === "squash" ? "squashed" : "abandoned"}.`,
            warnings:
              kind === "squash" ? [] : ["Hunk couldn’t check whether the working copy is current."],
          },
        });
      } finally {
        limit.mockRestore();
      }
      expect(repo.running()).toEqual([]);
    }
  });

  readsTest("still reads what changed when the new working copy can't be read", async () => {
    const repo = createReadsTestRepo(
      `if (has("ran") && args[args.indexOf("-r") + 1] === "@") fail("NO_WORKING_COPY");`,
    );
    const result = await repo.run({
      kind: "edit",
      source: repo.ref(repo.named(EDIT_TEST_ROWS.validate)),
    });
    expect(result.change).toMatchObject({ kind: "read" });
    expect(result.verdict.warnings).toEqual([]);
  });

  readsTest("names JJ's version first when that is what's wrong", async () => {
    const repo = createReadsTestRepo(
      `if (args.includes("--version")) { await Bun.sleep(200); console.log("jj 0.40.0"); process.exit(0); }
if (args.includes("op")) fail("NO_OPERATION");`,
    );
    expect(
      await repo.prepare({ kind: "edit", source: repo.ref(repo.named(EDIT_TEST_ROWS.validate)) }),
    ).toMatchObject({
      kind: "refused",
      reason: "Hunk changes history with jj 0.46.0 or newer. This is jj 0.40.0.",
    });
  });

  readsTest("reports the read that is asked first, not the one that fails first", async () => {
    const repo = createReadsTestRepo(
      `if (args.includes("200")) { await Bun.sleep(300); fail("ASKED_FIRST"); }
if (args.includes("bookmark")) fail("FAILED_FIRST");`,
    );
    expect(
      await repo.prepare({ kind: "edit", source: repo.ref(repo.named(EDIT_TEST_ROWS.validate)) }),
    ).toMatchObject({ kind: "refused", providerText: "ASKED_FIRST" });
    expect(repo.running()).toEqual([]);
  });

  readsTest("stops every read when the user cancels", async () => {
    const repo = createReadsTestRepo(
      `if (args.includes("bookmark")) { set("waiting"); await hang(); }`,
    );
    const abort = new AbortController();
    const preparation = repo.prepare(
      { kind: "edit", source: repo.ref(repo.named(EDIT_TEST_ROWS.validate)) },
      abort.signal,
    );
    while (!repo.has("waiting")) await Bun.sleep(10);
    abort.abort();
    expect(await preparation).toEqual({ kind: "cancelled" });
    expect(repo.running()).toEqual([]);
  });
});

readsTest("checks the files again when another command lands during the final check", async () => {
  const repo = createReadsTestRepo(
    // The current operation is asked only after the files were read and someone else ran a command.
    `if (has("applying") && !has("landed")) {
  if (args.includes("status")) {
    const child = Bun.spawn(["jj", ...args], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    const code = await child.exited;
    set("files-read");
    process.exit(code);
  }
  if (args.includes("op")) {
    while (!has("files-read")) await Bun.sleep(10);
    real("--ignore-working-copy", "describe", "-r", ${JSON.stringify(`description(substring:"${EDIT_TEST_ROWS.conflicted}")`)}, "-m", "landed meanwhile");
    set("landed");
  }
}`,
  );
  const result = await repo.run({
    kind: "edit",
    source: repo.ref(repo.named(EDIT_TEST_ROWS.validate)),
  });
  expect(result.verdict.outcome).toBe("completed");
  expect(repo.template(repo.named("landed meanwhile"), "description.first_line()")).toBe(
    "landed meanwhile",
  );
  const dryRuns = repo
    .calls()
    .filter(({ args }) => args.includes("edit") && args.includes("--no-integrate-operation"));
  expect(dryRuns).toHaveLength(2);
  // The preview, the early answer that no longer counts, the check at the new operation, the new
  // preview, and the read-back.
  expect(repo.calls().filter(({ args }) => args.includes("status"))).toHaveLength(5);
});

describe("the unsaved files an Abandon takes", () => {
  /** Save one more file right before the dry run, after Hunk has read which files are unsaved. */
  const saveBeforeDryRun = (flag: string) => `
if (has(${JSON.stringify(flag)}) && !has("late") && args.includes("abandon")) {
  set("late");
  writeFileSync("late.txt", "saved between two reads\\n");
}`;

  readsTest("names one saved while the question was being prepared", async () => {
    const repo = createReadsTestRepo(saveBeforeDryRun("asking"));
    repo.write("a.txt", "unsaved\n");
    repo.set("asking");
    expect(await repo.prepare({ kind: "abandon", sources: [repo.ref("@")] })).toMatchObject({
      kind: "ready",
      prepared: { facts: { files: { kind: "pending", paths: ["a.txt", "late.txt"] } } },
    });
  });

  readsTest("asks again for one saved during the check that Enter starts", async () => {
    const repo = createReadsTestRepo(saveBeforeDryRun("applying"));
    repo.write("a.txt", "unsaved\n");
    // New text in a file the question named makes Hunk prepare again, without a new question.
    const result = await repo.confirm({ kind: "abandon", sources: [repo.ref("@")] }, () =>
      repo.write("a.txt", "unsaved, and changed again\n"),
    );
    expect(repo.has("late")).toBe(true);
    expect(repo.has("ran")).toBe(false);
    expect(repo.files()).toMatchObject({ "late.txt": "saved between two reads\n" });
    expect(result).toMatchObject({
      kind: "not-run",
      reason: "changed",
      refreshed: {
        prepared: { facts: { files: { kind: "pending", paths: ["late.txt", "a.txt"] } } },
      },
    });
  });

  readsTest("refuses when JJ's list of them can't be read", async () => {
    const repo = createReadsTestRepo(
      `if (args.includes("diff") && args.includes("-T")) { console.log("not what Hunk expects"); process.exit(0); }`,
    );
    repo.write("a.txt", "unsaved\n");
    expect(await repo.prepare({ kind: "abandon", sources: [repo.ref("@")] })).toMatchObject({
      kind: "refused",
      reason: "JJ's output was not what Hunk expects.",
    });
  });
});
