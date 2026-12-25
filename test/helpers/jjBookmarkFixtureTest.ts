/** Builds the shared bookmark and tag sync-state repo that the history ref-label tests read. */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface JjBookmarkFixtureTestOptions {
  /** Init the repo with a colocated `.git` (the default) or as a JJ-only repo. */
  colocate?: boolean;
}

/**
 * Creates a jj repo with a bare Git `origin`, a teammate clone and a second workspace `peer`.
 *
 * Covers every bookmark and tag state the ref-label checks need: in sync, local ahead, moved back,
 * conflicted, untracked remote, deleted locally and never pushed. The default workspace sits on an
 * empty revision above `feat-ahead`; `peer` sits on `feat-synced`. Writes only under `root`.
 */
export function createJjBookmarkFixtureTest(options: JjBookmarkFixtureTestOptions = {}) {
  const colocate = options.colocate ?? true;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-bookmark-fixture-")));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  const teammate = join(root, "teammate");
  const peer = join(root, "peer");
  const config = join(root, "jj.toml");
  writeFileSync(
    config,
    '[user]\nname = "Test Designer"\nemail = "designer@example.com"\n[ui]\npaginate = "never"\n[signing]\nbehavior = "drop"\n[git]\nprivate-commits = "none()"\n',
  );
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: join(root, "xdg"),
    JJ_CONFIG: config,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };

  /** Run a command and return stdout, throwing with stderr on failure. */
  const run = (cmd: string[], cwd: string) => {
    const result = Bun.spawnSync(cmd, {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) {
      throw new Error(`${cmd.join(" ")} failed: ${result.stderr.toString()}`);
    }
    return result.stdout.toString();
  };
  const jj = (...args: string[]) => run(["jj", "--no-pager", "--color", "never", ...args], repo);
  const git = (cwd: string, ...args: string[]) =>
    run(["git", "-c", "user.name=Mate", "-c", "user.email=mate@example.com", ...args], cwd);
  const write = (name: string, text: string) => writeFileSync(join(repo, name), `${text}\n`);
  const commit = (parent: string, file: string, text: string, description: string) => {
    jj("new", parent);
    write(file, text);
    jj("describe", "-m", description);
  };

  git(root, "init", "-q", "--bare", remote);
  run(["jj", "git", "init", ...(colocate ? ["--colocate"] : ["--no-colocate"]), repo], root);
  jj("git", "remote", "add", "origin", remote);

  write("base.txt", "base");
  jj("describe", "-m", "base: start the project");
  jj("bookmark", "create", "main", "-r", "@");
  commit("main", "a.txt", "a1", "feat: part one of feature A");
  jj("bookmark", "create", "feat-ahead", "-r", "@");
  commit("main", "b.txt", "b1", "feat: feature B, pushed and in sync");
  jj("bookmark", "create", "feat-synced", "-r", "@");
  commit("main", "c.txt", "c1", "feat: feature C, pushed then conflicted");
  jj("bookmark", "create", "feat-conflict", "-r", "@");
  commit("main", "g.txt", "g1", "feat: feature G, deleted locally");
  jj("bookmark", "create", "feat-gone", "-r", "@");
  commit("main", "k.txt", "k1", "feat: feature K, moved backwards");
  jj("bookmark", "create", "feat-back", "-r", "@");
  commit("feat-back", "k2.txt", "k2", "feat: feature K, second step");
  jj("bookmark", "set", "feat-back", "-r", "@");
  jj(
    "git",
    "push",
    ...["main", "feat-ahead", "feat-synced", "feat-conflict", "feat-gone", "feat-back"].flatMap(
      (name) => ["-b", name],
    ),
  );
  // Never pushed.
  commit("main", "l.txt", "l1", "feat: feature L, never pushed");
  jj("bookmark", "create", "local-only", "-r", "@");
  // feat-ahead moves forward locally, feat-back moves backwards, feat-gone is deleted locally.
  commit("feat-ahead", "a2.txt", "a2", "feat: part two of feature A, not pushed yet");
  jj("bookmark", "set", "feat-ahead", "-r", "@");
  jj("bookmark", "set", "feat-back", "-r", "feat-back-", "--allow-backwards");
  jj("bookmark", "delete", "feat-gone");
  // The teammate pushes a new bookmark and moves feat-conflict; we move it too, then fetch.
  git(root, "clone", "-q", remote, teammate);
  git(teammate, "checkout", "-q", "-b", "teammate", "origin/main");
  writeFileSync(join(teammate, "t.txt"), "t\n");
  git(teammate, "add", "t.txt");
  git(teammate, "commit", "-q", "-m", "feat: teammate's work");
  git(teammate, "push", "-q", "origin", "teammate");
  git(teammate, "checkout", "-q", "-B", "feat-conflict", "origin/feat-conflict");
  writeFileSync(join(teammate, "c2.txt"), "c2\n");
  git(teammate, "add", "c2.txt");
  git(teammate, "commit", "-q", "-m", "feat: teammate moves feature C");
  git(teammate, "push", "-q", "origin", "feat-conflict");
  commit("feat-conflict", "c3.txt", "c3", "feat: our own step on feature C");
  jj("bookmark", "set", "feat-conflict", "-r", "@");
  jj("git", "fetch");
  // Tags with only an `@git` copy, then the default workspace on top of feat-ahead and `peer`.
  jj("tag", "set", "v0.1", "-r", "main");
  jj("new", "feat-ahead");
  jj("workspace", "add", "--name", "peer", peer, "-r", "feat-synced");
  jj("tag", "set", "v0.9", "-r", "feat-synced");

  return {
    root,
    repo,
    peer,
    remote,
    teammate,
    env,
    jj,
    git,
    /** Push `v0.1` to origin, fetch it, then move it locally so `v0.1@origin` stays on `main`. */
    moveTagAwayFromRemote() {
      jj("git", "push", "--tag", "v0.1");
      jj("git", "fetch");
      jj("tag", "set", "v0.1", "-r", "feat-synced", "--allow-move");
    },
    /**
     * Add bookmarks whose names jj quotes: `"a@b"` and `"q\"uote"` in sync on main's revision, and
     * `"r@mote"` with an out-of-sync remote copy, so labels must keep the quotes in both templates.
     */
    addQuotedBookmarks() {
      jj("bookmark", "create", "-r", "main", "--", '"a@b"', '"q\\"uote"');
      jj("bookmark", "create", "-r", "local-only", "--", '"r@mote"');
      jj("git", "push", "-b", 'exact:"r@mote"');
      jj("bookmark", "set", '"r@mote"', "-r", "feat-synced", "--allow-backwards");
    },
    /**
     * Make `race@origin` conflicted: the teammate pushes it, then force-pushes it sideways, and the
     * second fetch runs at the operation before the first, so jj merges two views that disagree
     * about where the remote ref moved. A fast-forward between the fetches would merge cleanly.
     */
    addConcurrentFetchConflict() {
      const op = jj(
        "--ignore-working-copy",
        "op",
        "log",
        "--no-graph",
        "-n",
        "1",
        "-T",
        "id.short(12)",
      ).trim();
      git(teammate, "checkout", "-q", "-B", "race", "origin/main");
      writeFileSync(join(teammate, "race.txt"), "one\n");
      git(teammate, "add", "race.txt");
      git(teammate, "commit", "-q", "-m", "feat: race, first push");
      git(teammate, "push", "-q", "origin", "race");
      jj("git", "fetch");
      git(teammate, "reset", "-q", "--hard", "HEAD~1");
      writeFileSync(join(teammate, "race.txt"), "two\n");
      git(teammate, "add", "race.txt");
      git(teammate, "commit", "-q", "-m", "feat: race, force-pushed");
      git(teammate, "push", "-q", "-f", "origin", "race");
      jj("--at-op", op, "git", "fetch");
    },
    /**
     * Add a second tracked remote, `upstream`, holding `feat-two`: pushed to both remotes, then
     * moved on and pushed to `origin` only, so `feat-two*` sits beside `feat-two@upstream`.
     */
    addSecondRemote() {
      const upstream = join(root, "upstream.git");
      git(root, "init", "-q", "--bare", upstream);
      jj("git", "remote", "add", "upstream", upstream);
      commit("main", "two.txt", "t1", "feat: feature two");
      jj("bookmark", "create", "feat-two", "-r", "@");
      jj("git", "push", "--remote", "origin", "-b", "feat-two");
      jj("bookmark", "track", "feat-two@upstream");
      jj("git", "push", "--remote", "upstream", "-b", "feat-two");
      commit("feat-two", "two2.txt", "t2", "feat: feature two, second step");
      jj("bookmark", "set", "feat-two", "-r", "@");
      jj("git", "push", "--remote", "origin", "-b", "feat-two");
    },
    /**
     * Add `late`: the teammate pushes it, we fetch it (it stays untracked), then create a local
     * `late` on `feat-synced`'s revision, so a same-named local sits beside an untracked remote.
     */
    addLocalBesideUntrackedRemote() {
      git(teammate, "checkout", "-q", "-B", "late", "origin/main");
      writeFileSync(join(teammate, "late.txt"), "late\n");
      git(teammate, "add", "late.txt");
      git(teammate, "commit", "-q", "-m", "feat: late, pushed by the teammate");
      git(teammate, "push", "-q", "origin", "late");
      jj("git", "fetch");
      jj("bookmark", "create", "late", "-r", "feat-synced");
    },
    /**
     * Describe the default workspace's `@`, put the bookmark `on-wc` on it and push it, so a later
     * edit that jj records on `@` moves `on-wc` away from its remote.
     */
    addWorkingCopyBookmark() {
      jj("describe", "-m", "wip: working copy that carries a bookmark");
      jj("bookmark", "create", "on-wc", "-r", "@");
      jj("git", "push", "-b", "on-wc");
    },
    /**
     * Map each commit id to jj's own `bookmarks` and `tags` labels as printed, in Hunk's kind order
     * (local bookmarks, remote bookmarks, local tags, remote tags; jj's order within a kind).
     */
    jjLabelsByCommit(): Map<string, string[]> {
      const text = jj(
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        "all()",
        "-T",
        'commit_id ++ " " ++ bookmarks.join("\\x1f") ++ "|" ++ tags.join("\\x1f") ++ "\\n"',
      );
      /** Local labels first, then remote copies (`name@remote`, never ending in a quote). */
      const inKindOrder = (labels: string[]) => {
        const isRemote = (label: string) => /@[^@"\s]+$/.test(label.replace(/\?\?$/, ""));
        return [...labels.filter((l) => !isRemote(l)), ...labels.filter(isRemote)];
      };
      const byCommit = new Map<string, string[]>();
      for (const line of text.split("\n")) {
        if (!line) continue;
        const [id, rest] = [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)];
        const [bookmarks = "", tags = ""] = rest.split("|");
        const clean = (list: string) => list.split("\x1f").filter(Boolean);
        byCommit.set(id, [...inKindOrder(clean(bookmarks)), ...inKindOrder(clean(tags))]);
      }
      return byCommit;
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
