import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJjHistoryWatchSignature } from "./historyWatchSignature";

const jjTest = Bun.which("jj") ? test : test.skip;
const roots: string[] = [];
afterEach(() => {
  // A jj that lost a race or was stopped can still be closing, and Windows keeps its folder until then.
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

/** Make a clone of a small remote, so that its bookmark has a tracked copy. */
function createSignatureTestRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-jj-signature-")));
  roots.push(root);
  const run = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(
      ["jj", "--config", 'user.name="Test"', "--config", "user.email=test@example.com", ...args],
      { cwd, stdin: "ignore" },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  const remote = join(root, "remote");
  const repo = join(root, "repo");
  run(root, "git", "init", "--colocate", remote);
  run(remote, "commit", "-m", "from the remote");
  run(remote, "bookmark", "create", "main", "-r", "@-");
  run(remote, "git", "export");
  // Not colocated: there, each local name has a `@git` copy that moves along and hides a miss.
  run(root, "git", "clone", "--no-colocate", join(remote, ".git"), repo);
  run(repo, "describe", "-m", "mine");
  return { root, remote, repo, run, jj: (...args: string[]) => run(repo, ...args) };
}

describe("readJjHistoryWatchSignature", () => {
  jjTest("changes with whatever the rows show, and with nothing else", async () => {
    const { root, remote, repo, run, jj } = createSignatureTestRepo();
    const read = () => readJjHistoryWatchSignature({ cwd: repo });
    let last = await read();
    /** Run one step and tell whether the signature moved. */
    const moved = async (step: () => unknown) => {
      step();
      const previous = last;
      last = await read();
      return previous !== last;
    };

    const steps: Array<[string, () => unknown]> = [
      ["describe", () => jj("describe", "-m", "mine, reworded")],
      ["new", () => jj("new", "-m", "next")],
      ["workspace", () => jj("workspace", "add", "--name", "other", join(root, "other"))],
      // A working copy on a commit that is no head, so only its own mark can tell.
      ["edit elsewhere", () => run(join(root, "other"), "edit", "description(substring:mine)")],
      ["workspace gone", () => jj("workspace", "forget", "other")],
      ["local bookmark", () => jj("bookmark", "create", "topic", "-r", "@-")],
      ["bookmark move", () => jj("bookmark", "set", "topic", "-r", "@")],
      ["tag", () => jj("tag", "set", "v1", "-r", "@-")],
      [
        "push",
        () => {
          jj("git", "push", "--bookmark", "topic", "--allow-empty-description");
          // Off the bookmark, so that untracking it below makes no new working copy.
          jj("new");
        },
      ],
      ["untrack", () => jj("bookmark", "untrack", "topic", "--remote", "origin")],
      ["config", () => jj("config", "set", "--repo", 'revset-aliases."trunk()"', "none()")],
      [
        "fetch",
        () => {
          run(remote, "new", "main", "-m", "newer there");
          run(remote, "bookmark", "set", "main", "-r", "@");
          run(remote, "git", "export");
          jj("git", "fetch");
        },
      ],
      [
        "push another",
        () => {
          jj("bookmark", "create", "both", "-r", "@-");
          jj("git", "push", "--bookmark", "both", "--allow-empty-description");
        },
      ],
      [
        // Moved here and deleted there: the rows say `both??`.
        "conflicted bookmark",
        () => {
          jj("bookmark", "set", "both", "-r", "v1", "--allow-backwards");
          run(remote, "git", "import");
          run(remote, "bookmark", "delete", "both");
          run(remote, "git", "export");
          jj("git", "fetch");
        },
      ],
      // To where it was: nothing moves, and the rows drop the `??`.
      ["settled bookmark", () => jj("bookmark", "set", "both", "-r", "v1")],
    ];
    for (const [name, step] of steps) expect(await moved(step), name).toBe(true);

    expect(await moved(() => undefined)).toBe(false);
    // Reading never records, so an edit no command has seen yet doesn't move it.
    expect(await moved(() => writeFileSync(join(repo, "edited.txt"), "new\n"))).toBe(false);
    const operations = () => jj("--ignore-working-copy", "op", "log", "--no-graph", "-T", "id");
    const before = operations();
    await read();
    expect(operations()).toBe(before);
  });

  jjTest("rejects with JJ's own first line, and stops when asked", async () => {
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "hunk-jj-signature-none-")));
    roots.push(elsewhere);
    await expect(readJjHistoryWatchSignature({ cwd: elsewhere })).rejects.toThrow(
      /^Error: There is no jj repo in "\."$/,
    );
    const abort = new AbortController();
    abort.abort(new Error("stopped"));
    await expect(
      readJjHistoryWatchSignature({ cwd: elsewhere, signal: abort.signal }),
    ).rejects.toThrow("stopped");
  });
});
