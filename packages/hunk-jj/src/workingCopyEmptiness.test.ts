import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJjVcsAdapter } from ".";

const jjTest = Bun.which("jj") ? test : test.skip;
const unixJjTest = Bun.which("jj") && process.platform !== "win32" ? test : test.skip;
setDefaultTimeout(60_000);

const roots: string[] = [];
const initialJjConfig = process.env.JJ_CONFIG;
const setTestLimit = (ms: number) => (process.env.HUNK_TEST_EMPTINESS_LIMIT_MS = String(ms));
// A label that a busy machine is too late for would fail a test about something else.
beforeEach(() => void setTestLimit(30_000));
afterEach(() => {
  delete process.env.HUNK_TEST_EMPTINESS_LIMIT_MS;
  if (initialJjConfig === undefined) delete process.env.JJ_CONFIG;
  else process.env.JJ_CONFIG = initialJjConfig;
  // A jj that lost a race or was stopped can still be closing, and Windows keeps its folder until then.
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

/** Run a command and return its output, or throw with what it said. */
function runTest(command: string[], cwd: string) {
  const result = Bun.spawnSync(command, { cwd, stdin: "ignore", env: { ...process.env } });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

/** Make a repository with one changed revision and two workspaces on empty ones. */
function createEmptinessTestRepo({ colocate = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-jj-emptiness-")));
  roots.push(root);
  const config = join(root, "jj.toml");
  const configure = (extra = "") =>
    writeFileSync(config, `[user]\nname = "Test"\nemail = "test@example.com"\n${extra}`);
  configure();
  process.env.JJ_CONFIG = config;
  const repo = join(root, "repo");
  const peer = join(root, "peer");
  const jj = (args: string[], cwd = repo) => runTest(["jj", "--no-pager", ...args], cwd);
  jj(["git", "init", colocate ? "--colocate" : "--no-colocate", repo], root);
  writeFileSync(join(repo, "base.txt"), "base\n");
  jj(["commit", "-m", "base"]);
  jj(["describe", "-m", "mine"]);
  jj(["workspace", "add", "--name", "peer", "-r", "@-", peer]);
  jj(["describe", "-m", "theirs"], peer);
  // A second command settles both folders, so that no check meets a stale one.
  jj(["status"]);
  return {
    root,
    repo,
    peer,
    jj,
    configure,
    operation: () => jj(["--ignore-working-copy", "op", "log", "--no-graph", "-n1", "-T", "id"]),
    /** Count the operations stored, those no operation log lists included. */
    storedOperations: () => readdirSync(join(repo, ".jj/repo/op_store/operations")).length,
  };
}

/** Read which subjects the rows would call empty, as history shows them after one open. */
async function readEmptyTestSubjects(
  adapter: ReturnType<typeof createJjVcsAdapter>,
  cwd: string,
  graphStyle?: "default" | "native",
) {
  const opened = await adapter.history.open({ all: true }, { cwd });
  const source = graphStyle ? await opened.openGraph!(graphStyle) : opened;
  try {
    const page = await source.read({ limit: 20 });
    return page.commits
      .filter((commit) => commit.isEmpty)
      .map((commit) => commit.subject)
      .sort();
  } finally {
    await source.close();
    await opened.close();
  }
}

/** Make a `jj` that runs shell `lines` first; `$*` holds its arguments. */
function createWrappedTestJj(root: string, lines: string) {
  const executable = join(root, "wrapped-jj");
  writeFileSync(executable, `#!/bin/sh\n${lines}\nexec ${Bun.which("jj")} "$@"\n`);
  chmodSync(executable, 0o755);
  return executable;
}

describe("empty working copies", () => {
  jjTest("shows one only while its folder holds no edits, in every graph style", async () => {
    const { repo, peer, jj } = createEmptinessTestRepo();
    const both = async () => {
      const adapter = createJjVcsAdapter();
      const rows = await readEmptyTestSubjects(adapter, repo);
      expect(await readEmptyTestSubjects(adapter, repo, "native")).toEqual(rows);
      return rows;
    };
    expect(await both()).toEqual(["mine", "theirs"]);
    writeFileSync(join(peer, "edit.txt"), "edit\n");
    expect(await both()).toEqual(["mine"]);
    writeFileSync(join(repo, "base.txt"), "changed\n");
    expect(await both()).toEqual([]);
    writeFileSync(join(repo, "base.txt"), "base\n");
    rmSync(join(peer, "edit.txt"));
    expect(await both()).toEqual(["mine", "theirs"]);
    rmSync(join(peer, "base.txt"));
    expect(await both()).toEqual(["mine"]);

    // JJ names no workspace once one is left, and a merge can be empty too.
    jj(["workspace", "forget", "peer"]);
    jj(["new", "description(exact:'mine\n')", "description(exact:'theirs\n')", "-m", "merge"]);
    expect(await both()).toContain("merge");
  });

  jjTest("needs every folder on a shared revision to be clean", async () => {
    const { repo, peer, jj } = createEmptinessTestRepo();
    jj(["edit", "description(exact:'mine\n')"], peer);
    expect(await readEmptyTestSubjects(createJjVcsAdapter(), repo)).toContain("mine");
    writeFileSync(join(peer, "edit.txt"), "edit\n");
    expect(await readEmptyTestSubjects(createJjVcsAdapter(), repo)).not.toContain("mine");
  });

  unixJjTest("records nothing, touches no file and starts no signing program", async () => {
    const { root, repo, peer, jj, configure, operation } = createEmptinessTestRepo();
    const signed = join(root, "signed");
    const signer = join(root, "signer");
    writeFileSync(signer, `#!/bin/sh\ntouch ${signed}\nexit 1\n`);
    chmodSync(signer, 0o755);
    configure(
      `[signing]\nbehavior = "own"\nbackend = "gpg"\nbackends.gpg.program = "${signer}"\n` +
        `[snapshot]\nauto-update-stale = true\n`,
    );
    writeFileSync(join(peer, "edit.txt"), "edit\n");
    const state = () => ({
      operation: operation(),
      recorded: jj([
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        "all()",
        "-T",
        'commit_id ++ "\\n"',
      ]),
      files: [repo, peer].map((folder) =>
        readdirSync(folder).filter((name) => !name.startsWith(".")),
      ),
    });
    const before = state();
    const adapter = createJjVcsAdapter();
    expect(await readEmptyTestSubjects(adapter, repo)).toEqual(["mine"]);
    for (let check = 0; check < 3; check += 1)
      await adapter.history.watchSignature({ all: true }, { cwd: repo });
    expect(state()).toEqual(before);
    expect(existsSync(signed)).toBe(false);
  });

  jjTest("asks about an edit once per operation", async () => {
    const { repo, peer, jj, storedOperations } = createEmptinessTestRepo();
    const { history } = createJjVcsAdapter();
    const watch = () => history.watchSignature({ all: true }, { cwd: repo });
    const clean = await watch();
    const start = storedOperations();
    expect(await watch()).toBe(clean);
    expect(storedOperations()).toBe(start);

    writeFileSync(join(peer, "edit.txt"), "edit\n");
    const edited = await watch();
    expect(edited).not.toBe(clean);
    const once = storedOperations();
    expect(once).toBeGreaterThan(start);
    for (let check = 0; check < 10; check += 1) expect(await watch()).toBe(edited);
    expect(storedOperations()).toBe(once);

    jj(["bookmark", "create", "here", "-r", "@-"]);
    const recorded = storedOperations();
    await watch();
    expect(storedOperations()).toBeGreaterThan(recorded);
  });

  jjTest("gives a new fingerprint before an edit made again could keep its label", async () => {
    const { repo, peer, jj } = createEmptinessTestRepo();
    const edit = () => writeFileSync(join(peer, "edit.txt"), "edit\n");
    const takeBack = () => rmSync(join(peer, "edit.txt"));
    const between: Array<[string, (adapter: ReturnType<typeof createJjVcsAdapter>) => unknown]> = [
      ["refresh", () => undefined],
      ["Ctrl+R", (adapter) => adapter.history.recordWorkingCopy({ cwd: repo })],
      [
        "operations that end where they began",
        () => {
          jj(["bookmark", "create", "passing", "-r", "@-"]);
          jj(["bookmark", "forget", "passing"]);
        },
      ],
    ];
    for (const [name, step] of between) {
      for (const graphStyle of ["default", "native"] as const) {
        const adapter = createJjVcsAdapter();
        const watch = () => adapter.history.watchSignature({ all: true }, { cwd: repo });
        edit();
        const covered = await watch();
        takeBack();
        await step(adapter);
        const rows = await readEmptyTestSubjects(adapter, repo, graphStyle);
        edit();
        // Rows that say empty must not sit under a fingerprint that already counts as shown.
        if (rows.includes("theirs")) expect(await watch(), name).not.toBe(covered);
        expect(await readEmptyTestSubjects(adapter, repo, graphStyle), name).toEqual(["mine"]);
        takeBack();
      }
    }
  });

  jjTest(
    "shows the label again after the refresh by hand that follows a taken back edit",
    async () => {
      const { repo, peer } = createEmptinessTestRepo();
      const adapter = createJjVcsAdapter();
      writeFileSync(join(peer, "edit.txt"), "edit\n");
      expect(await readEmptyTestSubjects(adapter, repo)).toEqual(["mine"]);
      rmSync(join(peer, "edit.txt"));
      expect(await readEmptyTestSubjects(adapter, repo)).toEqual(["mine"]);
      await adapter.history.recordWorkingCopy({ cwd: repo });
      expect(await readEmptyTestSubjects(adapter, repo)).toEqual(["mine", "theirs"]);
    },
  );

  jjTest("says nothing about rows from before an edit JJ recorded since", async () => {
    const { repo, peer, jj } = createEmptinessTestRepo();
    const source = await createJjVcsAdapter().history.open({ all: true }, { cwd: repo });
    writeFileSync(join(peer, "edit.txt"), "edit\n");
    jj(["status"], peer);
    // A graph switch keeps the operation that the rows on screen came from.
    const switched = await source.openGraph!("native");
    const page = await switched.read({ limit: 20 });
    expect(page.commits.find((commit) => commit.subject === "theirs")!.isEmpty).toBeUndefined();
    await switched.close();
    await source.close();
  });

  jjTest("asks the folder it runs in when JJ saved none for that workspace", async () => {
    const { repo, peer, jj } = createEmptinessTestRepo();
    // JJ before 0.38 saved no folders, and later versions don't add them to such a repository.
    writeFileSync(join(repo, ".jj/repo/workspace_store/index"), "");
    expect(jj(["workspace", "list", "-T", 'json(root) ++ "\\n"'])).toBe("null\nnull\n");
    const rows = (cwd: string) => readEmptyTestSubjects(createJjVcsAdapter(), cwd);
    expect(await rows(repo)).toEqual(["mine"]);
    expect(await rows(peer)).toEqual(["theirs"]);

    const { history } = createJjVcsAdapter();
    const watch = () => history.watchSignature({ all: true }, { cwd: repo });
    const clean = await watch();
    writeFileSync(join(repo, "edit.txt"), "edit\n");
    expect(await rows(repo)).toEqual([]);
    expect(await watch()).not.toBe(clean);
    rmSync(join(repo, "edit.txt"));

    // On a shared revision the other folder counts too, and nobody can tell where that is.
    jj(["edit", "description(exact:'mine\n')"], peer);
    writeFileSync(join(peer, "edit.txt"), "edit\n");
    expect(await rows(repo)).not.toContain("mine");
  });

  jjTest("asks the folder it runs in after that workspace was moved", async () => {
    const { root, repo, peer, jj } = createEmptinessTestRepo();
    const moved = join(root, "moved");
    renameSync(peer, moved);
    expect(await readEmptyTestSubjects(createJjVcsAdapter(), moved)).toEqual(["mine", "theirs"]);
    writeFileSync(join(moved, "edit.txt"), "edit\n");
    expect(await readEmptyTestSubjects(createJjVcsAdapter(), moved)).toEqual(["mine"]);

    // JJ calls a shared revision current for both workspaces, so each still needs its own folder.
    rmSync(join(moved, "edit.txt"));
    jj(["edit", "description(exact:'mine\n')"], moved);
    writeFileSync(join(repo, "edit.txt"), "edit\n");
    expect(await readEmptyTestSubjects(createJjVcsAdapter(), moved)).not.toContain("mine");
  });

  jjTest("doesn't take another workspace's folder for a moved one", async () => {
    const { root, peer, jj } = createEmptinessTestRepo();
    const second = join(root, "second");
    jj(["workspace", "add", "--name", "second", "-r", "@-", second]);
    jj(["edit", "description(exact:'theirs\n')"], second);
    jj(["status"]);
    writeFileSync(join(peer, "edit.txt"), "edit\n");
    // The clean folder now sits where JJ saved the edited one, on the same revision.
    renameSync(peer, join(root, "away"));
    renameSync(second, peer);
    expect(await readEmptyTestSubjects(createJjVcsAdapter(), peer)).toEqual(["mine"]);
  });

  jjTest("reads the workspaces right when a user's template aliases reuse its words", async () => {
    const { repo, peer, jj, configure } = createEmptinessTestRepo();
    const words = ["target", "current_workspace", "name", "root", "empty", "commit_id"];
    configure(`[template-aliases]\n${words.map((word) => `${word} = '"yes"'\n`).join("")}`);
    // Only the check is asked, because the rows' own template uses some of these words.
    const { history } = createJjVcsAdapter();
    const watch = () => history.watchSignature({ all: true }, { cwd: repo });
    const clean = await watch();
    expect(clean.match(/^[0-9a-f]+ empty$/gm)).toHaveLength(2);
    jj(["edit", "description(exact:'mine\n')"], peer);
    writeFileSync(join(peer, "edit.txt"), "edit\n");
    expect(await watch()).not.toMatch(/^[0-9a-f]+ empty$/m);
  });

  jjTest("asks again after the same Hunk opens another workspace", async () => {
    const { repo, peer } = createEmptinessTestRepo();
    writeFileSync(join(repo, ".jj/repo/workspace_store/index"), "");
    const adapter = createJjVcsAdapter();
    expect(await readEmptyTestSubjects(adapter, repo)).toEqual(["mine"]);
    expect(await readEmptyTestSubjects(adapter, peer)).toEqual(["theirs"]);
    expect(await readEmptyTestSubjects(adapter, repo)).toEqual(["mine"]);
  });

  unixJjTest("keeps one answer for a folder and a link to it", async () => {
    const { root, repo, peer } = createEmptinessTestRepo();
    const link = join(root, "link");
    symlinkSync(repo, link);
    const { history } = createJjVcsAdapter();
    writeFileSync(join(peer, "edit.txt"), "edit\n");
    const watched = await history.watchSignature({ all: true }, { cwd: link });
    // Opening asks JJ for the folder and gets the real one, and the check gets the link.
    const source = await history.open({ all: true }, { cwd: link });
    await source.read({ limit: 20 });
    await source.close();
    expect(await history.watchSignature({ all: true }, { cwd: link })).toBe(watched);
  });

  jjTest("says nothing about a stale, moved or replaced folder", async () => {
    const { root, repo, peer, jj, configure } = createEmptinessTestRepo();
    const rows = () => readEmptyTestSubjects(createJjVcsAdapter(), repo);
    const away = join(root, "away");
    renameSync(peer, away);
    expect(await rows()).toEqual(["mine"]);
    // Another repository in the same place, on an empty revision of its own.
    jj(["git", "init", "--no-colocate", peer], root);
    const strangers = () => readdirSync(join(peer, ".jj/repo/op_store/operations")).length;
    writeFileSync(join(peer, "strange.txt"), "strange\n");
    const before = strangers();
    expect(await rows()).toEqual(["mine"]);
    expect(strangers()).toBe(before);
    rmSync(peer, { recursive: true, force: true });
    renameSync(away, peer);
    expect(await rows()).toEqual(["mine", "theirs"]);

    configure("[snapshot]\nauto-update-stale = true\n");
    jj(["--ignore-working-copy", "rebase", "-r", "peer@", "-d", "root()"]);
    expect(await rows()).toEqual(["mine"]);
    expect(existsSync(join(peer, "base.txt"))).toBe(true);
  });

  jjTest("says nothing while a Git change waits for JJ", async () => {
    const { repo, storedOperations } = createEmptinessTestRepo({ colocate: true });
    expect(await readEmptyTestSubjects(createJjVcsAdapter(), repo)).toEqual(["mine", "theirs"]);
    runTest(["git", "branch", "fetched", "HEAD"], repo);
    const adapter = createJjVcsAdapter();
    expect(await readEmptyTestSubjects(adapter, repo)).not.toContain("mine");
    const once = storedOperations();
    for (let check = 0; check < 5; check += 1)
      await adapter.history.watchSignature({ all: true }, { cwd: repo });
    expect(storedOperations()).toBe(once);
    await adapter.history.recordWorkingCopy({ cwd: repo });
    expect(await readEmptyTestSubjects(adapter, repo)).toEqual(["mine", "theirs"]);
  });

  unixJjTest("opens history without the label when jj refuses the question", async () => {
    const { root, repo } = createEmptinessTestRepo();
    const jjExecutable = createWrappedTestJj(
      root,
      'case "$*" in *--no-integrate-operation*|*"workspace list"*) echo "error: unexpected argument" >&2; exit 2;; esac',
    );
    const adapter = createJjVcsAdapter({ jjExecutable });
    expect(await readEmptyTestSubjects(adapter, repo)).toEqual([]);
    expect(await adapter.history.watchSignature({ all: true }, { cwd: repo })).toContain("\n");
  });

  unixJjTest("doesn't let anything that hangs hold up the rows, the check or closing", async () => {
    const { root, repo, peer, jj } = createEmptinessTestRepo();
    const hung = join(root, "hung");
    const timed = async (work: () => Promise<unknown>) => {
      const started = performance.now();
      await work();
      return performance.now() - started;
    };
    for (const pattern of [`*"-R ${peer} "*`, '*"workspace list"*']) {
      // The child leaves the process group and keeps the output open, so killing jj doesn't end the
      // wait for it. A drive that stopped answering has the same effect.
      const jjExecutable = createWrappedTestJj(
        root,
        `case "$*" in ${pattern}) echo hung >> ${hung}; perl -MPOSIX -e 'POSIX::setsid(); sleep 12' & wait;; esac`,
      );
      rmSync(hung, { force: true });
      // The limits people get: half a second for the rows, two seconds for the check.
      delete process.env.HUNK_TEST_EMPTINESS_LIMIT_MS;
      const adapter = createJjVcsAdapter({ jjExecutable });
      const source = await adapter.history.open({ all: true }, { cwd: repo });
      expect(await timed(() => source.read({ limit: 20 })), pattern).toBeLessThan(1_800);
      await source.close();
      const closing = await adapter.history.open({ all: true }, { cwd: repo });
      expect(await timed(async () => closing.close()), pattern).toBeLessThan(1_500);

      const watch = () => adapter.history.watchSignature({ all: true }, { cwd: repo });
      let first = "";
      expect(await timed(async () => (first = await watch())), pattern).toBeLessThan(5_000);
      jj(["new", "-m", "next"]);
      expect(await watch(), pattern).not.toBe(first);
      expect(existsSync(hung), pattern).toBe(true);
    }
  });

  unixJjTest("holds a late answer against an edit only in the automatic check", async () => {
    const { root, repo, peer } = createEmptinessTestRepo();
    const slow = join(root, "slow");
    writeFileSync(slow, "");
    const adapter = createJjVcsAdapter({
      jjExecutable: createWrappedTestJj(
        root,
        `case "$*" in *"-R ${peer} "*) [ -e ${slow} ] && exec sleep 20;; esac`,
      ),
    });
    setTestLimit(2_000);
    expect(await readEmptyTestSubjects(adapter, repo)).not.toContain("theirs");
    rmSync(slow);
    setTestLimit(30_000);
    expect(await readEmptyTestSubjects(adapter, repo)).toEqual(["mine", "theirs"]);

    writeFileSync(slow, "");
    setTestLimit(2_000);
    await adapter.history.watchSignature({ all: true }, { cwd: repo });
    rmSync(slow);
    setTestLimit(30_000);
    expect(await readEmptyTestSubjects(adapter, repo)).not.toContain("theirs");
  });

  unixJjTest("takes the labels away while the automatic check gets no answer", async () => {
    const { root, repo, peer } = createEmptinessTestRepo();
    const slow = join(root, "slow");
    for (const pattern of ['*"op log"*"--template id"*', '*"workspace list"*']) {
      const adapter = createJjVcsAdapter({
        jjExecutable: createWrappedTestJj(
          root,
          `case "$*" in ${pattern}) [ -e ${slow} ] && exec sleep 20;; esac`,
        ),
      });
      const watch = async (isSlow: boolean) => {
        if (isSlow) writeFileSync(slow, "");
        setTestLimit(isSlow ? 1_000 : 30_000);
        try {
          return await adapter.history.watchSignature({ all: true }, { cwd: repo });
        } finally {
          rmSync(slow, { force: true });
          setTestLimit(30_000);
        }
      };
      const answered = await watch(false);
      const unanswered = await watch(true);
      expect(unanswered, pattern).not.toBe(answered);
      expect(await readEmptyTestSubjects(adapter, repo), pattern).toEqual([]);
      // Nothing keeps history refreshing while the answer stays away.
      expect(await watch(true), pattern).toBe(unanswered);
      // A label that a refresh by hand brings back sits under a new fingerprint.
      await adapter.history.recordWorkingCopy({ cwd: repo });
      expect(await readEmptyTestSubjects(adapter, repo), pattern).toEqual(["mine", "theirs"]);
      writeFileSync(join(peer, "edit.txt"), "edit\n");
      expect(await watch(true), pattern).not.toBe(unanswered);
      // Take the edit back before the rows look, because they would hold on to having seen it.
      rmSync(join(peer, "edit.txt"));
      expect(await readEmptyTestSubjects(adapter, repo), pattern).toEqual([]);
      expect(await watch(false), pattern).toBe(answered);
      expect(await readEmptyTestSubjects(adapter, repo), pattern).toEqual(["mine", "theirs"]);
    }
  });

  unixJjTest("learns nothing from a check that history cancelled", async () => {
    const { root, repo, peer } = createEmptinessTestRepo();
    const slow = join(root, "slow");
    const asked = join(root, "asked");
    writeFileSync(slow, "");
    const jjExecutable = createWrappedTestJj(
      root,
      `case "$*" in *"-R ${peer} "*) if [ -e ${slow} ]; then echo $$ > ${asked}; exec sleep 60; fi;; esac`,
    );
    const adapter = createJjVcsAdapter({ jjExecutable });
    const source = await adapter.history.open({ all: true }, { cwd: repo });
    while (!existsSync(asked) || !readFileSync(asked, "utf8").trim()) await Bun.sleep(5);
    await source.close();
    const pid = Number(readFileSync(asked, "utf8"));
    const isAlive = () => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    // Closing ends the check and waits for it, so nothing holds the folder afterwards.
    expect(isAlive()).toBe(false);
    rmSync(slow);
    expect(await readEmptyTestSubjects(adapter, repo)).toEqual(["mine", "theirs"]);
  });

  unixJjTest("waits for the automatic check it cancels", async () => {
    const { root, repo, peer } = createEmptinessTestRepo();
    const slow = join(root, "slow");
    const asked = join(root, "asked");
    writeFileSync(slow, "");
    const jjExecutable = createWrappedTestJj(
      root,
      `case "$*" in *"-R ${peer} "*) if [ -e ${slow} ]; then echo $$ > ${asked}; exec sleep 60; fi;; esac`,
    );
    const adapter = createJjVcsAdapter({ jjExecutable });
    const abort = new AbortController();
    const watch = Promise.resolve(
      adapter.history.watchSignature({ all: true }, { cwd: repo, signal: abort.signal }),
    ).catch((error: unknown) => error);
    while (!existsSync(asked) || !readFileSync(asked, "utf8").trim()) await Bun.sleep(5);
    abort.abort(new Error("stopped"));
    expect(await watch).toEqual(new Error("stopped"));
    const pid = Number(readFileSync(asked, "utf8"));
    const isAlive = () => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    expect(isAlive()).toBe(false);
    rmSync(slow);
    expect(await readEmptyTestSubjects(adapter, repo)).toEqual(["mine", "theirs"]);
  });

  jjTest("lets jj commands work in a folder while checks run there", async () => {
    const { repo, peer, jj } = createEmptinessTestRepo();
    const { history } = createJjVcsAdapter();
    let working = true;
    const checks = (async () => {
      while (working) await history.watchSignature({ all: true }, { cwd: repo });
    })();
    for (let count = 0; count < 20; count += 1) {
      writeFileSync(join(peer, "work.txt"), `${count}\n`);
      const commit = Bun.spawn(["jj", "commit", "-m", `work ${count}`], {
        cwd: peer,
        stdin: "ignore",
        stderr: "pipe",
        env: { ...process.env },
      });
      expect(await commit.exited, await new Response(commit.stderr).text()).toBe(0);
    }
    working = false;
    await checks;
    expect(
      jj(["log", "--no-graph", "-r", "all()", "-T", 'description.first_line() ++ "\\n"']),
    ).toContain("work 19");
  });
});
