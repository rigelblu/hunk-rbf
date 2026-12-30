/**
 * Pins how long each history operation waits for JJ, counted in steps.
 *
 * The steps are the longest chain of `jj` calls in which each starts after the one before it ended.
 * Reads that start together share one. A read that waits for another one's answer adds one, unless a
 * longer chain runs beside it, which the operation waits for anyway. Time itself depends on the
 * machine, and the number of calls says nothing about waiting, so neither can guard an operation's
 * speed.
 *
 * A new read that fits beside the others keeps these numbers. One that makes the operation wait
 * longer raises them: put it beside another read first, and raise a number only when that can't be
 * done.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionVcsMutationRequest } from "hunkdiff/extension";
import { createJjEditTestRepo, EDIT_TEST_ROWS } from "../../../test/helpers/jjEditTestRepo";
import { createJjMutationCapability } from "./mutationRunner";

setDefaultTimeout(60_000);
/** How long each call is held, so that a busy machine rarely ends one before its neighbor starts. */
const HOLD_SECONDS = 0.15;
/**
 * Count steps in up to three attempts. A call that starts or ends much later than its neighbors
 * counts as a step of its own. That is chance, while a read that has to wait fails every attempt.
 */
function stepTest(name: string, run: () => Promise<void>) {
  // The wrapper is a script with a shebang line, which Windows can't start.
  const canRun = Bun.which("jj") && process.platform !== "win32";
  (canRun ? test : test.skip)(name, run, { retry: 2 });
}

const repos: Array<ReturnType<typeof createJjEditTestRepo>> = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

/** Create the shared repository with a `jj` that writes down when each call starts and ends. */
function createStepTestRepo() {
  const repo = createJjEditTestRepo();
  repos.push(repo);
  const calls = join(repo.root, "calls");
  const jjExecutable = join(repo.root, "jj-steps");
  // A plain shell script starts in a few milliseconds, also when eight of them start on two cores.
  writeFileSync(
    jjExecutable,
    `#!/bin/sh
: > "${calls}/$$.start"
jj "$@"
code=$?
sleep ${HOLD_SECONDS}
: > "${calls}/$$.end"
exit $code
`,
  );
  chmodSync(jjExecutable, 0o755);

  /** Run one piece of work and count the steps it waited for. */
  const countSteps = async <Value>(work: () => Promise<Value>) => {
    rmSync(calls, { recursive: true, force: true });
    mkdirSync(calls);
    const value = await work();
    const at = (file: string) => statSync(join(calls, file)).mtimeMs;
    const ranges = readdirSync(calls)
      .filter((file) => file.endsWith(".start"))
      .map((file) => ({ start: at(file), end: at(file.replace(/start$/, "end")) }))
      .sort((left, right) => left.end - right.end);
    // Always taking the call that ends first gives the longest chain. Two chains side by side can
    // drift apart, so a stretch in which some `jj` runs may hold more than one step.
    let steps = 0;
    let chainEnd = 0;
    for (const { start, end } of ranges) {
      if (start < chainEnd) continue;
      steps += 1;
      chainEnd = end;
    }
    return { value, steps };
  };

  const capability = createJjMutationCapability({ env: repo.env, jjExecutable });
  return {
    ...repo,
    /** Prepare and run one operation, and count the steps of both halves. */
    async run(request: ExtensionVcsMutationRequest) {
      const prepared = await countSteps(() => capability.prepare(request, { cwd: repo.dir }));
      const preparation = prepared.value;
      if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
      const applied = await countSteps(() =>
        capability.apply(
          preparation.prepared.handleId,
          {
            signal: new AbortController().signal,
            async run(invocation) {
              const child = Bun.spawnSync([invocation.executable, ...invocation.args], {
                cwd: invocation.cwd,
                // Squash asks for a message when both revisions have one. Take JJ's own proposal.
                env: { ...repo.env, JJ_EDITOR: "true" },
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
          },
          { cwd: repo.dir },
        ),
      );
      expect(applied.value).toMatchObject({ kind: "ran", verdict: { outcome: "completed" } });
      return { prepare: prepared.steps, apply: applied.steps };
    },
  };
}

describe("steps a history operation waits for", () => {
  stepTest("changes the working copy", async () => {
    const repo = createStepTestRepo();
    const source = repo.ref(repo.named(EDIT_TEST_ROWS.validate));
    expect(await repo.run({ kind: "edit", source })).toEqual({ prepare: 5, apply: 5 });
  });

  stepTest("rebases one revision, and three as fast as one", async () => {
    const steps = [];
    for (const count of [1, 3]) {
      const repo = createStepTestRepo();
      const sources = Array.from({ length: count }, (_, index) => {
        repo.jj("new", repo.named(EDIT_TEST_ROWS.parse), "-m", `move ${index}`);
        return repo.ref("@");
      });
      repo.jj("new", repo.named(EDIT_TEST_ROWS.report));
      const [first, ...rest] = sources;
      steps.push(
        await repo.run({
          kind: "rebase",
          sources: [first!, ...rest],
          destination: repo.ref(repo.named(EDIT_TEST_ROWS.report)),
          placement: "onto",
        }),
      );
    }
    expect(steps).toEqual([
      { prepare: 5, apply: 5 },
      { prepare: 5, apply: 5 },
    ]);
  });

  stepTest("squashes, abandons, creates and undoes", async () => {
    const repo = createStepTestRepo();
    const report = () => repo.ref(repo.named(EDIT_TEST_ROWS.report));
    const steps = {
      create: await repo.run({ kind: "create", mode: "on-top", parents: [report()] }),
      undo: await repo.run({ kind: "undo" }),
      squash: await repo.run({
        kind: "squash",
        sources: [report()],
        destination: repo.ref(repo.named(EDIT_TEST_ROWS.validate)),
      }),
      abandon: await repo.run({
        kind: "abandon",
        sources: [repo.ref(repo.named(EDIT_TEST_ROWS.conflicted))],
      }),
    };
    expect(steps).toEqual({
      create: { prepare: 5, apply: 5 },
      // JJ's own record of the operation has to be followed: which one it undid, and to what.
      undo: { prepare: 7, apply: 7 },
      squash: { prepare: 5, apply: 5 },
      // The command's own operation is read again apart from a snapshot that came with it.
      abandon: { prepare: 8, apply: 8 },
    });
  });
});
