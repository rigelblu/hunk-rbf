import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionVcsMutationExecution,
  ExtensionVcsMutationRevisionRef,
} from "hunkdiff/extension";
import { createJjEditTestRepo, EDIT_TEST_ROWS } from "../../../test/helpers/jjEditTestRepo";
import { createJjMutationCapability } from "./mutationRunner";

setDefaultTimeout(30_000);
const jjTest = Bun.which("jj") ? test : test.skip;
const repos: Array<ReturnType<typeof createJjEditTestRepo>> = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});
const {
  parse: PARSE,
  validate: VALIDATE,
  report: REPORT,
  conflicted: TIDY,
  agent: AGENT,
} = EDIT_TEST_ROWS;

/** Drive the real provider in the shared fixture, and record each command it runs. */
function createEditTestRepo(jjExecutable?: string) {
  const repo = createJjEditTestRepo();
  repos.push(repo);
  const { dir, env } = repo;
  const commands: string[][] = [];
  const execution: ExtensionVcsMutationExecution = {
    signal: new AbortController().signal,
    async run(invocation) {
      commands.push(invocation.args);
      const child = Bun.spawnSync([invocation.executable, ...invocation.args], {
        cwd: invocation.cwd,
        env,
        stdin: "ignore",
      });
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
  };
  const capability = createJjMutationCapability({ env, jjExecutable });
  const prepare = (source: ExtensionVcsMutationRevisionRef) =>
    capability.prepare({ kind: "edit", source }, { cwd: dir });
  return {
    ...repo,
    commands,
    prepare,
    subjects: () => repo.template("all()", 'description.first_line() ++ "\\n"').split("\n"),
    async edit(source: ExtensionVcsMutationRevisionRef) {
      const preparation = await prepare(source);
      if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
      return {
        prepared: preparation.prepared,
        result: await capability.apply(preparation.prepared.handleId, execution, { cwd: dir }),
      };
    },
    apply: (handleId: string) => capability.apply(handleId, execution, { cwd: dir }),
  };
}

describe("editing a revision with real jj", () => {
  jjTest("makes the exact revision the working copy, with one operation", async () => {
    const repo = createEditTestRepo();
    const source = repo.ref(repo.named(VALIDATE));
    const before = { operations: repo.operations(), files: repo.files() };
    const preparation = await repo.prepare(source);
    // Preparing moves nothing.
    expect({ operations: repo.operations(), files: repo.files() }).toEqual(before);
    if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));

    const result = await repo.apply(preparation.prepared.handleId);

    expect(result).toMatchObject({
      kind: "ran",
      isWorkingCopyStale: false,
      verdict: {
        outcome: "completed",
        notes: ["JJ discarded the revision you left, because it was empty and had no description."],
        warnings: [],
        selectAfter: source,
      },
    });
    expect(repo.ref("@")).toEqual(source);
    expect(Object.keys(repo.files())).toEqual(repo.tracked("@"));
    expect(repo.operations().slice(1)).toEqual(before.operations);
    expect(repo.operations()[0]).toStartWith("edit commit");
    expect(repo.commands).toHaveLength(1);
    expect(repo.subjects()).not.toContain("(no description set)");
    // The preview showed the same: which revision goes, and nothing about the one that stays.
    expect(preparation.prepared.preview?.revisions).toMatchObject([
      { before: [{ isWorkingCopy: true, isEmpty: true }], after: [] },
    ]);
    repo.jj("undo");
    expect(repo.files()).toEqual(before.files);
  });

  jjTest("says when a local file that JJ hadn't recorded would go into the revision", async () => {
    const repo = createEditTestRepo();
    repo.jj("new", "main", "-m", "ignores it");
    repo.write(".gitignore", "validate.ts\n");
    repo.jj("status");
    repo.write("validate.ts", "mine\n");
    const target = repo.ref(repo.named(VALIDATE));
    const { result } = await repo.edit(target);
    if (result.kind !== "ran") throw new Error("unreachable");
    expect(result.verdict).toMatchObject({
      outcome: "completed",
      warnings: [
        "JJ left 1 file on disk as it was, because it wasn't recorded. The next jj command puts it into this revision.",
      ],
    });
    expect(repo.files()["validate.ts"]).toBe("mine\n");
    const command = /run: jj (restore --from [0-9a-f]+)$/.exec(result.verdict.notes[0]!)![1]!;
    repo.jj(...command.split(" "));
    expect(repo.files()["validate.ts"]).toBe("validate\n");
  });

  // The stand-in for JJ is a shell script.
  (process.platform === "win32" ? test.skip : jjTest)(
    "says so when it can't check the working copy afterwards",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "hunk-edit-jj-"));
      try {
        const ran = join(dir, "ran");
        const executable = join(dir, "jj");
        writeFileSync(
          executable,
          `#!/bin/sh\ncase " $* " in *" status "*) if [ -e "${ran}" ]; then echo broken >&2; exit 1; fi ;; *" --no-integrate-operation "*) ;; *" edit "*) touch "${ran}" ;; esac\nexec "${Bun.which("jj")}" "$@"\n`,
          { mode: 0o755 },
        );
        const repo = createEditTestRepo(executable);
        const { result } = await repo.edit(repo.ref(repo.named(VALIDATE)));
        expect(result).toMatchObject({
          kind: "ran",
          verdict: { warnings: ["Hunk couldn’t check whether the working copy is current."] },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  jjTest("keeps the revision it leaves when that one holds anything", async () => {
    for (const [name, prepare, notes] of [
      [
        "unrecorded files",
        (repo: ReturnType<typeof createEditTestRepo>) => repo.write("p.txt", "unsaved\n"),
        ["JJ recorded your file changes in the revision you left."],
      ],
      ["a description", (repo) => repo.jj("describe", "-m", "keep me"), []],
      ["a bookmark", (repo) => repo.jj("bookmark", "create", "here", "-r", "@"), []],
      [
        "a child",
        (repo) => {
          repo.jj("new", "-m", "child");
          repo.jj("edit", "@-");
        },
        [],
      ],
    ] as Array<[string, (repo: ReturnType<typeof createEditTestRepo>) => void, string[]]>) {
      const repo = createEditTestRepo();
      prepare(repo);
      const left = repo.ref("@").logicalId!;
      const { result } = await repo.edit(repo.ref(repo.named(PARSE)));
      expect([name, result]).toMatchObject([
        name,
        { kind: "ran", verdict: { outcome: "completed", notes, warnings: [] } },
      ]);
      expect([name, repo.template(left, "change_id")]).toEqual([name, left]);
      if (name === "unrecorded files") {
        expect(repo.tracked(left)).toContain("p.txt");
        expect(existsSync(join(repo.dir, "p.txt"))).toBe(false);
      }
    }
  });

  jjTest("follows a descendant that recording the files rebases", async () => {
    const repo = createEditTestRepo();
    await repo.edit(repo.ref(repo.named(VALIDATE)));
    repo.write("late.ts", "unsaved\n");
    const report = repo.ref(repo.named(REPORT));
    const { result } = await repo.edit(report);
    expect(result).toMatchObject({
      kind: "ran",
      verdict: { outcome: "completed", selectAfter: { logicalId: report.logicalId } },
    });
    expect(repo.ref("@").logicalId).toBe(report.logicalId);
    expect(repo.ref("@").revisionId).not.toBe(report.revisionId);
    expect(repo.files()["late.ts"]).toBe("unsaved\n");
  });

  jjTest(
    "writes a conflicted revision's markers and says so, also after recording files",
    async () => {
      for (const isPending of [false, true]) {
        const repo = createEditTestRepo();
        if (isPending) {
          await repo.edit(repo.ref(repo.named(PARSE)));
          repo.write("late.ts", "unsaved\n");
        }
        const { prepared, result } = await repo.edit(repo.ref(repo.named(TIDY)));
        expect(prepared.projection.warnings).toEqual([
          "This revision has conflicts, so your files will contain conflict markers.",
        ]);
        expect(result).toMatchObject({
          verdict: {
            outcome: "completed",
            warnings: ["This revision has conflicts, so your files contain conflict markers."],
          },
        });
        expect(repo.files()["shared.ts"]).toContain("<<<<<<<");
      }
    },
  );

  jjTest("reaches one version of a divergent change, and never past unrecorded files", async () => {
    const repo = createEditTestRepo();
    const report = repo.ref(repo.named(REPORT)).logicalId!;
    repo.jj("describe", "-r", report, "-m", `${REPORT}, here`);
    repo.jj("--at-op", "@-", "describe", "-r", report, "-m", `${REPORT}, there`);
    const versions = () =>
      repo
        .template(`change_id(${report})`, 'commit_id ++ " " ++ divergent ++ "\\n"')
        .trim()
        .split("\n")
        .sort();
    const before = versions();
    expect(before).toHaveLength(2);
    expect(before.every((line) => line.endsWith("true"))).toBe(true);
    const [first] = before.map((line) => line.split(" ")[0]!);
    const { result } = await repo.edit({ revisionId: first!, logicalId: report });
    expect(result).toMatchObject({ verdict: { outcome: "completed", warnings: [] } });
    expect(repo.ref("@").revisionId).toBe(first!);
    expect(versions()).toEqual(before);

    repo.write("p.txt", "unsaved\n");
    const operations = repo.operations();
    const other = before[1]!.split(" ")[0]!;
    expect(await repo.prepare({ revisionId: other, logicalId: report })).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("divergent and your working copy has unrecorded"),
    });
    expect(repo.operations()).toEqual(operations);
    expect(existsSync(join(repo.dir, "p.txt"))).toBe(true);
  });

  jjTest("leaves immutable revisions and other workspaces alone", async () => {
    const repo = createEditTestRepo();
    const operations = repo.operations();
    expect(await repo.prepare(repo.ref("main"))).toMatchObject({
      kind: "refused",
      reason: "Can't change to an immutable revision. Press n for a new revision on top.",
    });
    expect(await repo.prepare(repo.ref(repo.named(AGENT)))).toMatchObject({
      kind: "refused",
      reason: "This is workspace agent's working copy. Press n for a new revision on top.",
      facts: { revisions: [{ workspaceNames: ["agent"], isWorkingCopy: false }] },
    });
    expect(repo.operations()).toEqual(operations);
    expect(repo.run(repo.agentDir, ["status"])).toContain(AGENT);
  });

  jjTest("runs nothing when another workspace moved onto the revision meanwhile", async () => {
    const repo = createEditTestRepo();
    const source = repo.ref(repo.named(REPORT));
    const preparation = await repo.prepare(source);
    if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
    repo.run(repo.agentDir, ["edit", source.logicalId!]);
    const operations = repo.operations();
    expect(await repo.apply(preparation.prepared.handleId)).toMatchObject({
      kind: "not-run",
      reason: "changed",
      refreshed: {
        kind: "refused",
        reason: "This is workspace agent's working copy. Press n for a new revision on top.",
      },
    });
    expect(repo.commands).toEqual([]);
    expect(repo.operations()).toEqual(operations);
  });

  jjTest("refuses while this working copy is stale", async () => {
    const repo = createEditTestRepo();
    repo.jj("describe", "-m", "changed elsewhere");
    const here = repo.ref("@").logicalId!;
    repo.run(repo.agentDir, ["edit", here]);
    writeFileSync(join(repo.agentDir, "report.ts"), "changed by the agent\n");
    repo.run(repo.agentDir, ["status"]);
    expect(await repo.prepare(repo.ref(repo.named(PARSE)))).toMatchObject({
      kind: "refused",
      isWorkingCopyStale: true,
    });
  });
});
