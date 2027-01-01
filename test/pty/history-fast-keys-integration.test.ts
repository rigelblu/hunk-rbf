/**
 * Presses an operation key and the keys around it in one terminal write, as a fast typist does,
 * and asks JJ which revisions really changed. Every case runs in each kind of repository that an
 * operation has gone wrong in before: revisions JJ didn't create itself, pushed ones and divergent
 * ones, next to a fresh repository.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPtyHarness, sleep } from "./harness";

const harness = createPtyHarness();
const roots: string[] = [];
const jjTest = Bun.which("jj") ? test : test.skip;
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const END = "\x1b[F";
const SHIFT_UP = "\x1b[1;2A";
/** One wheel notch down over the rows. It only scrolls, so it must never change an outcome. */
const WHEEL = "\x1b[<65;20;12M";
const NAMES = ["one", "two", "three", "four", "five"] as const;
setDefaultTimeout(60_000);
afterEach(async () => {
  await harness.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type RepositoryKind = "fresh" | "cloned" | "operations abandoned" | "pushed" | "divergent";

/** Build one line of five named revisions with an empty working copy on top. */
function createFastKeysTestRepo(kind: RepositoryKind) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-fast-keys-")));
  roots.push(root);
  const config = join(root, "jj.toml");
  writeFileSync(
    config,
    '[user]\nname="Fast Tester"\nemail="fast@example.invalid"\n[signing]\nbehavior="drop"\n[revset-aliases]\n"immutable_heads()"="none()"\n',
  );
  const profile = join(root, "profile");
  mkdirSync(join(profile, "hunk"), { recursive: true });
  writeFileSync(
    join(profile, "hunk", "config.toml"),
    'history_view="jj"\nhistory_auto_refresh=false\nprompt_save_view_preferences=false\n',
  );
  const env = {
    JJ_CONFIG: config,
    JJ_CONFIG_TOML: undefined,
    // Squash combines two descriptions in an editor. This one keeps the text and leaves.
    JJ_EDITOR: "true",
    EDITOR: undefined,
    VISUAL: undefined,
    XDG_CONFIG_HOME: profile,
  };
  const cwd = join(root, "repo");
  const remote = join(root, "remote.git");
  const run = (directory: string, command: string[]) => {
    const result = Bun.spawnSync(command, {
      cwd: directory,
      env: { ...process.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode) throw new Error(`${command.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trim();
  };
  const jj = (...args: string[]) => run(cwd, ["jj", "--no-pager", "--color", "never", ...args]);

  if (kind === "cloned") {
    const origin = join(root, "origin");
    mkdirSync(origin);
    const git = (...args: string[]) =>
      run(origin, [
        "git",
        ...[
          "user.name=Fast Tester",
          "user.email=fast@example.invalid",
          "commit.gpgsign=false",
        ].flatMap((setting) => ["-c", setting]),
        ...args,
      ]);
    git("init", "-q", "-b", "main");
    for (const name of NAMES) {
      writeFileSync(join(origin, `${name}.txt`), `${name}\n`);
      git("add", ".");
      git("commit", "-q", "-m", name);
    }
    run(root, ["jj", "git", "clone", origin, cwd]);
  } else {
    run(root, ["jj", "git", "init", cwd]);
    for (const [index, name] of NAMES.entries()) {
      if (index) jj("new");
      writeFileSync(join(cwd, `${name}.txt`), `${name}\n`);
      jj("describe", "-m", kind === "divergent" && name === "five" ? "draft" : name);
    }
    if (kind === "divergent") {
      // Two commands that rewrote the same draft leave two versions of "five".
      const operation = jj("op", "log", "--no-graph", "-n", "1", "-T", "id");
      const five = jj("log", "--no-graph", "-r", "@", "-T", "commit_id");
      jj("describe", "-m", "five");
      jj("new");
      jj("--ignore-working-copy", "--at-op", operation, "describe", "-r", five, "-m", "five other");
      jj("log", "--no-graph", "-r", "@");
    } else jj("new");
  }
  if (kind === "pushed") {
    run(root, ["git", "init", "-q", "--bare", remote]);
    jj("git", "remote", "add", "origin", remote);
    for (const name of ["three", "five"]) {
      jj("bookmark", "create", `pushed-${name}`, "-r", `description(exact:"${name}\\n")`);
      jj("git", "push", "--bookmark", `pushed-${name}`);
    }
  }
  if (kind === "operations abandoned") jj("op", "abandon", "..@-");

  /** Name every revision's parents and changed files, so one comparison shows everything that moved. */
  const shape = () =>
    Object.fromEntries(
      jj(
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        "all() ~ root()",
        "-T",
        'coalesce(description.first_line(), if(current_working_copy, "@", "?")) ++ "\\t" ++ parents.map(|p| coalesce(p.description().first_line(), "root")).join(",") ++ "\\t" ++ self.diff().files().map(|f| f.path()).join(",") ++ "\\n"',
      )
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [name, parents = "", files = ""] = line.split("\t");
          return [name!, `${parents} [${files}]`];
        }),
    );
  const operation = () =>
    jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
  return { cwd, env, jj, shape, operation };
}

/** Turn each `<click NAME>` into a left click on the subject of the row that shows it now. */
function withClicksTest(keys: string, text: string) {
  return keys.replace(/<click (\w+)>/gu, (_, name: string) => {
    // tuistory's text() begins with a leading newline; drop it so line index + 1 is the terminal row.
    const lines = text.replace(/^\n/u, "").split("\n");
    // A pushed bookmark is named after its revision, so its hyphen must not count as a word's end.
    const subject = new RegExp(`(?<![\\w-])${name}(?![\\w-])`, "u");
    const y = lines.findIndex((line) => subject.test(line));
    if (y < 0) throw new Error(`No row shows ${name}:\n${text}`);
    const at = `${lines[y]!.search(subject) + 1};${y + 1}`;
    return `\x1b[<0;${at}M\x1b[<0;${at}m`;
  });
}

/** The other version of a divergent "five" keeps its own parent unless its parent goes. */
const BASE = {
  one: "root [one.txt]",
  two: "one [two.txt]",
  three: "two [three.txt]",
  four: "three [four.txt]",
  five: "four [five.txt]",
  "@": "five []",
};
const CASES: {
  name: string;
  /** What to send at once. `<click NAME>` clicks the row of that revision. */
  keys: string;
  /** The dock's own words once the preview may run. New runs at once and has none. */
  ready?: string;
  expected: Record<string, string>;
  other?: string;
  /** JJ moves the other divergent version along, and Hunk can't tell yet which one is which. */
  refusesDivergent?: boolean;
}[] = [
  {
    name: "Rebase onto",
    keys: `${DOWN}R${DOWN}${DOWN}\r`,
    ready: "Enter Rebase",
    expected: { ...BASE, five: "three [five.txt]", "@": "four []" },
  },
  {
    name: "Rebase after",
    keys: `${DOWN}R${DOWN}${DOWN}A\r`,
    ready: "Enter Rebase",
    expected: { ...BASE, four: "five [four.txt]", five: "three [five.txt]", "@": "four []" },
    refusesDivergent: true,
  },
  {
    name: "Rebase before",
    keys: `${DOWN}R${DOWN}${DOWN}B\r`,
    ready: "Enter Rebase",
    expected: { ...BASE, five: "two [five.txt]", three: "five [three.txt]", "@": "four []" },
    refusesDivergent: true,
  },
  {
    name: "Squash",
    keys: `${DOWN}S${DOWN}\r`,
    ready: "Enter Squash",
    expected: {
      one: "root [one.txt]",
      two: "one [two.txt]",
      three: "two [three.txt]",
      four: "three [five.txt,four.txt]",
      "@": "four []",
    },
    // "five other" holds the same five.txt, so once four gets it its own diff empties.
    other: "four []",
  },
  {
    name: "Abandon",
    keys: `${DOWN}a${DOWN}\r`,
    ready: "Enter Abandon",
    expected: {
      one: "root [one.txt]",
      two: "one [two.txt]",
      three: "two [three.txt]",
      five: "three [five.txt]",
      "@": "five []",
    },
    other: "three [five.txt]",
  },
  {
    name: "Squash of a marked revision",
    // Marks "five", moves on to "four", and clears the marks right after S.
    keys: `${DOWN}m${DOWN}SM\r`,
    ready: "Enter Squash",
    expected: {
      one: "root [one.txt]",
      two: "one [two.txt]",
      three: "two [three.txt]",
      four: "three [five.txt,four.txt]",
      "@": "four []",
    },
    other: "four []",
  },
  {
    name: "Rebase onto a clicked revision",
    // The arrow goes on from the row the click chose.
    keys: `${DOWN}R<click two>${UP}\r`,
    ready: "Enter Rebase",
    expected: { ...BASE, five: "three [five.txt]", "@": "four []" },
  },
  {
    name: "Squash into a clicked revision",
    keys: `${DOWN}S<click four>\r`,
    ready: "Enter Squash",
    expected: {
      one: "root [one.txt]",
      two: "one [two.txt]",
      three: "two [three.txt]",
      four: "three [five.txt,four.txt]",
      "@": "four []",
    },
    other: "four []",
  },
  {
    name: "Abandon of a clicked revision",
    keys: `${DOWN}a<click four>\r`,
    ready: "Enter Abandon",
    expected: {
      one: "root [one.txt]",
      two: "one [two.txt]",
      three: "two [three.txt]",
      five: "three [five.txt]",
      "@": "five []",
    },
    other: "three [five.txt]",
  },
  {
    name: "Rebase with wheel turns between the keys",
    keys: `${DOWN}${WHEEL}R${WHEEL}${DOWN}${WHEEL}${DOWN}${WHEEL}\r`,
    ready: "Enter Rebase",
    expected: { ...BASE, five: "three [five.txt]", "@": "four []" },
  },
  {
    name: "Abandon with wheel turns between the keys",
    keys: `${DOWN}${WHEEL}a${WHEEL}${DOWN}${WHEEL}\r`,
    ready: "Enter Abandon",
    expected: {
      one: "root [one.txt]",
      two: "one [two.txt]",
      three: "two [three.txt]",
      five: "three [five.txt]",
      "@": "five []",
    },
    other: "three [five.txt]",
  },
  {
    name: "New",
    keys: `${DOWN}${DOWN}n${DOWN}`,
    expected: { ...BASE, "@": "four []" },
  },
];

describe.each(["fresh", "cloned", "operations abandoned", "pushed", "divergent"] as const)(
  "fast keys in a %s repository",
  (kind) => {
    for (const {
      name,
      keys,
      ready,
      expected,
      other = "four [five.txt]",
      refusesDivergent,
    } of CASES)
      jjTest(`${name} changes exactly the chosen revisions`, async () => {
        const repo = createFastKeysTestRepo(kind);
        const extra = (state: string): Record<string, string> =>
          kind === "divergent" ? { "five other": state } : {};
        expect(repo.shape()).toEqual({ ...BASE, ...extra("four [five.txt]") });
        const before = repo.operation();
        const session = await harness.launchHunk({
          // Only the line with the working copy, so a row's place never depends on the repository.
          args: ["log", "::@", "--vcs", "jj", "--no-extensions"],
          cwd: repo.cwd,
          env: repo.env,
          cols: 120,
          // Short enough that the wheel really scrolls these rows away.
          rows: name.includes("wheel") ? 18 : 40,
        });
        try {
          await session.waitForText(/one\b/, { timeout: 15_000 });
          await session.waitIdle();
          session.writeRaw(withClicksTest(keys, await session.text({ trimEnd: true })));
          if (kind === "divergent" && refusesDivergent) {
            await session.waitForText(/could not recognize the source and destination/, {
              timeout: 15_000,
            });
            expect(repo.operation()).toBe(before);
            return;
          }
          if (ready) {
            await harness.waitForSnapshot(session, (text) => text.includes(ready), 15_000);
            await session.waitIdle();
            // The Enter in the burst came before the preview was ready, so nothing has run.
            expect(repo.operation()).toBe(before);
            await session.press("enter");
          }
          for (let i = 0; i < 300 && repo.operation() === before; i++) await sleep(100);
          expect(repo.shape()).toEqual({ ...expected, ...extra(other) });
        } finally {
          session.close();
        }
      });
  },
);

jjTest("text typed in the same burst as F never runs as a history key", async () => {
  const repo = createFastKeysTestRepo("fresh");
  const session = await harness.launchHunk({
    args: ["log", "::@", "--vcs", "jj", "--no-extensions"],
    cwd: repo.cwd,
    env: repo.env,
    cols: 120,
    rows: 40,
  });
  try {
    await session.waitForText(/one\b/, { timeout: 15_000 });
    await session.waitIdle();
    // As history keys, q quits, t opens the themes and o chooses Onto.
    session.writeRaw("RAFqto");
    await session.waitForText(/Type part of a bookmark or tag name|Enter searches/);
    await session.waitIdle();
    const text = await session.text();
    expect(text).toContain("Find rebase destination");
    expect(text).toContain("<< after >>");
    expect(text).not.toContain("Enter/click accept");
  } finally {
    session.close();
  }
});

jjTest(
  "Alt+G in the same burst as Rebase switches to Graph view and still rebases the chosen revision",
  async () => {
    const repo = createFastKeysTestRepo("fresh");
    writeFileSync(
      join(repo.env.XDG_CONFIG_HOME, "hunk", "config.toml"),
      'history_view="timeline"\nhistory_auto_refresh=false\nprompt_save_view_preferences=false\n',
    );
    const before = repo.operation();
    const session = await harness.launchHunk({
      args: ["log", "::@", "--vcs", "jj", "--no-extensions"],
      cwd: repo.cwd,
      env: repo.env,
      cols: 120,
      rows: 40,
    });
    try {
      await session.waitForText(/Commits on/, { timeout: 15_000 });
      await session.waitForText(/one\b/, { timeout: 15_000 });
      await session.waitIdle();
      // Switch timeline to Hunk Graph view, step onto "five", start Rebase and move onto "three".
      session.writeRaw(`\x1bg${DOWN}R${DOWN}${DOWN}\r`);
      const screen = await harness.waitForSnapshot(
        session,
        (text) => text.includes("Enter Rebase"),
        15_000,
      );
      await session.waitIdle();
      expect(repo.operation()).toBe(before);
      expect(screen).not.toContain("Commits on");
      expect(screen).toContain("●");
      await session.press("enter");
      for (let i = 0; i < 300 && repo.operation() === before; i++) await sleep(100);
      expect(repo.shape()).toEqual({ ...BASE, five: "three [five.txt]", "@": "four []" });
    } finally {
      session.close();
    }
  },
);

jjTest(
  "bound Split key in a burst with arrows, click and Enter splits only the chosen revision",
  async () => {
    const repo = createFastKeysTestRepo("fresh");
    // Give "five" a second file so the diff editor can split it cleanly into two non-empty parts.
    repo.jj("edit", 'description(exact:"five\\n")');
    writeFileSync(join(repo.cwd, "five-extra.txt"), "extra\n");
    repo.jj("new");
    const root = join(repo.cwd, "..");
    const editor = join(root, "split-editor.cjs");
    writeFileSync(
      editor,
      `
      const fs = require("node:fs"), path = require("node:path");
      const stage = process.argv[2];
      if (stage === "diff") {
        const right = process.argv.at(-1);
        fs.rmSync(path.join(right, "five-extra.txt"), { force: true });
      } else if (stage === "desc") {
        const file = process.argv.at(-1);
        const text = fs.readFileSync(file, "utf8");
        let n = 0;
        fs.writeFileSync(
          file,
          text.replace(/^five$/gm, () => \`five part \${++n}\`),
        );
      }
      process.exit(0);
    `,
    );
    writeFileSync(
      repo.env.JJ_CONFIG,
      `\n[ui]\ndiff-editor = ${JSON.stringify([process.execPath, editor, "diff", "$left", "$right"])}\neditor = ${JSON.stringify([process.execPath, editor, "desc"])}\n`,
      { flag: "a" },
    );
    writeFileSync(
      join(repo.env.XDG_CONFIG_HOME, "hunk", "config.toml"),
      'history_view="jj"\nhistory_auto_refresh=false\nprompt_save_view_preferences=false\n\n[keybindings]\n"hunk.history.splitRevision"="alt+s"\n',
    );
    const before = repo.operation();
    const session = await harness.launchHunk({
      args: ["log", "::@", "--vcs", "jj", "--no-extensions"],
      cwd: repo.cwd,
      env: { ...repo.env, JJ_EDITOR: undefined },
      cols: 120,
      rows: 40,
    });
    try {
      await session.waitForText(/one\b/, { timeout: 15_000 });
      await session.waitIdle();
      // Step onto "five", invoke bound Split, then send keys/click/Enter that must not retarget or run early.
      session.writeRaw(
        withClicksTest(`${DOWN}\x1bs${DOWN}<click two>\r`, await session.text({ trimEnd: true })),
      );
      await harness.waitForSnapshot(session, (text) => text.includes("Enter Split"), 15_000);
      await session.waitIdle();
      expect(repo.operation()).toBe(before);
      await session.press("enter");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("1 revision was split."),
        20_000,
      );
      expect(repo.shape()).toEqual({
        one: "root [one.txt]",
        two: "one [two.txt]",
        three: "two [three.txt]",
        four: "three [four.txt]",
        "five part 1": "four [five.txt]",
        "five part 2": "five part 1 [five-extra.txt]",
        "@": "five part 2 []",
      });
    } finally {
      session.close();
    }
  },
);

jjTest(
  "a mark on one of two divergent versions never jumps to the other when its own is abandoned",
  async () => {
    const repo = createFastKeysTestRepo("divergent");
    const fiveId = repo.jj(
      "log",
      "--no-graph",
      "-r",
      'description(exact:"five\\n")',
      "-T",
      "commit_id",
    );
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--no-extensions"],
      cwd: repo.cwd,
      env: repo.env,
      cols: 120,
      rows: 40,
    });
    try {
      await session.waitForText(/five other/, { timeout: 15_000 });
      await session.waitIdle();
      // Mark "five" (one of two divergent versions), leaving "five other" unmarked.
      session.writeRaw(withClicksTest("<click five>m", await session.text({ trimEnd: true })));
      await harness.waitForSnapshot(session, (text) => text.includes("✓ "), 10_000);
      // Abandon the marked version externally so only "five other" remains.
      repo.jj("abandon", fiveId);
      const afterAbandon = repo.operation();
      // Refresh, then press Abandon + Enter: Hunk must refuse and never act on "five other".
      session.writeRaw("\x12");
      await harness.waitForSnapshot(session, (text) => text.includes("History refreshed."), 15_000);
      await session.waitIdle();
      session.writeRaw("a\r");
      const refused = await harness.waitForSnapshot(
        session,
        (text) => text.includes("couldn’t be resolved") || text.includes("Enter Abandon"),
        15_000,
      );
      expect(refused).toContain("couldn’t be resolved");
      expect(refused).not.toContain("Enter Abandon");
      expect(repo.operation()).toBe(afterAbandon);
      expect(repo.shape()["five other"]).toBe("four [five.txt]");
    } finally {
      session.close();
    }
  },
);

/** Build a 265-commit JJ repository quickly so End must load a second page. */
function createMultiPageTestRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-fast-keys-pages-")));
  roots.push(root);
  const config = join(root, "jj.toml");
  writeFileSync(
    config,
    '[user]\nname="Fast Tester"\nemail="fast@example.invalid"\n[signing]\nbehavior="drop"\n[revset-aliases]\n"immutable_heads()"="none()"\n',
  );
  const profile = join(root, "profile");
  mkdirSync(join(profile, "hunk"), { recursive: true });
  writeFileSync(
    join(profile, "hunk", "config.toml"),
    'history_view="jj"\nhistory_auto_refresh=false\nprompt_save_view_preferences=false\n',
  );
  const env = {
    JJ_CONFIG: config,
    JJ_CONFIG_TOML: undefined,
    XDG_CONFIG_HOME: profile,
  };
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const gitEnv = {
    ...process.env,
    HOME: root,
    GIT_CONFIG_GLOBAL: join(root, ".absent-gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const init = Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd, env: gitEnv });
  if (init.exitCode) throw new Error(init.stderr.toString());
  const chunks: string[] = [];
  for (let i = 1; i <= 600; i++) {
    const name = `c${String(i).padStart(3, "0")}`;
    const body = `${name}\n`;
    chunks.push(
      `commit refs/heads/main\nmark :${i}\nauthor Fast Tester <fast@example.invalid> ${1700000000 + i} +0000\ncommitter Fast Tester <fast@example.invalid> ${1700000000 + i} +0000\ndata ${name.length}\n${name}\n` +
        (i > 1 ? `from :${i - 1}\n` : "") +
        `M 100644 inline ${name}.txt\ndata ${body.length}\n${body}\n`,
    );
  }
  const imported = Bun.spawnSync(["git", "fast-import", "--quiet"], {
    cwd,
    env: gitEnv,
    stdin: Buffer.from(chunks.join("")),
  });
  if (imported.exitCode) throw new Error(imported.stderr.toString());
  const jj = (...args: string[]) => {
    const result = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode) throw new Error(`${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trim();
  };
  jj("git", "init", "--colocate");
  return { cwd, env, jj };
}

jjTest(
  "three marks in one burst count for Abandon, Squash and Rebase, and marking a row twice toggles it off",
  async () => {
    const repo = createFastKeysTestRepo("fresh");
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--no-extensions"],
      cwd: repo.cwd,
      env: repo.env,
      cols: 120,
      rows: 40,
    });
    try {
      await session.waitForText(/one/, { timeout: 15_000 });
      await session.waitIdle();

      // Same row marked twice in one burst toggles on then off.
      session.writeRaw(`${DOWN}mm`);
      await session.waitIdle();
      const afterToggle = await session.text({ trimEnd: true });
      expect(afterToggle).toContain("No explicit selection");

      // Three marks + Abandon in one burst names all 3.
      session.writeRaw(`m${DOWN}m${DOWN}ma`);
      const abandonRefusal = await harness.waitForSnapshot(
        session,
        (text) => text.includes("3 are marked"),
        10_000,
      );
      expect(abandonRefusal).toContain("3 are marked");
      await session.press("escape");
      await harness.waitForSnapshot(
        session,
        (text) => !/Esc (Dismiss|Close|Cancel)/.test(text),
        10_000,
      );
      session.writeRaw("M");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("No explicit selection"),
        10_000,
      );

      // Three marks + Rebase + click one in one burst moves all 3, and one Undo restores everything.
      const beforeMove = repo.operation();
      session.writeRaw(
        withClicksTest(
          `${UP}${UP}m${DOWN}m${DOWN}mR<click one>`,
          await session.text({ trimEnd: true }),
        ),
      );
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("Rebase · 3 revisions") && text.includes("Enter Rebase"),
        15_000,
      );
      session.writeRaw("\r");
      await harness.waitForSnapshot(
        session,
        (text) => repo.operation() !== beforeMove && text.includes("Moved 3 revisions onto"),
        15_000,
      );
      expect(repo.shape()).toEqual({
        one: "root [one.txt]",
        two: "one [two.txt]",
        three: "one [three.txt]",
        four: "three [four.txt]",
        five: "four [five.txt]",
        "@": "two []",
      });
      await session.press("escape");
      await harness.waitForSnapshot(
        session,
        (text) => !/Esc (Dismiss|Close|Cancel)/.test(text),
        10_000,
      );
      const afterMove = repo.operation();
      session.writeRaw("u");
      await harness.waitForSnapshot(session, (text) => text.includes("Enter Undo"), 15_000);
      session.writeRaw("\r");
      await harness.waitForSnapshot(
        session,
        // "two" is above "five" until the undone list shows, and a running Undo takes no keys.
        (text) =>
          repo.operation() !== afterMove &&
          !text.includes("Enter Undo") &&
          text.indexOf("five") < text.indexOf("two"),
        15_000,
      );
      expect(repo.shape()).toEqual(BASE);
      await session.waitIdle();

      // Three marks + Squash + click one in one burst squashes all 3 into one.
      const beforeSquash = repo.operation();
      session.writeRaw(
        withClicksTest(
          `<click five>m${DOWN}m${DOWN}mS<click one>`,
          await session.text({ trimEnd: true }),
        ),
      );
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("3 revisions will be squashed.") && text.includes("Enter Squash"),
        15_000,
      );
      session.writeRaw("\r");
      await harness.waitForSnapshot(
        session,
        (text) => repo.operation() !== beforeSquash && text.includes("3 revisions"),
        15_000,
      );
      expect(repo.shape()).toEqual({
        one: "root [five.txt,four.txt,one.txt,three.txt]",
        two: "one [two.txt]",
        "@": "two []",
      });
    } finally {
      session.close();
    }
  },
);

jjTest(
  "End, Shift+Up and R in one burst across a page load moves every revision in the range, and one Undo restores them",
  async () => {
    const repo = createMultiPageTestRepo();
    const readBottomParents = () =>
      Object.fromEntries(
        repo
          .jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            'subject(regex:"^c00[1-5]$")',
            "-T",
            'description.first_line() ++ "=" ++ parents.map(|p| if(p.root(), "root", p.description().first_line())).join(",") ++ "\\n"',
          )
          .trim()
          .split("\n")
          .map((line) => line.split("=") as [string, string]),
      );
    const beforeParents = readBottomParents();
    expect(beforeParents).toEqual({
      c005: "c004",
      c004: "c003",
      c003: "c002",
      c002: "c001",
      c001: "root",
    });
    const op = () =>
      repo.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id").trim();

    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--no-extensions"],
      cwd: repo.cwd,
      env: repo.env,
      cols: 120,
      rows: 36,
    });
    try {
      await session.waitForText(/\d+\+ commits/, { timeout: 15_000 });
      await session.waitIdle();
      const before = op();
      session.writeRaw(`${END}${SHIFT_UP}${SHIFT_UP}R${UP}`);
      await harness.waitForSnapshot(
        session,
        (snapshot) =>
          snapshot.includes("Rebase · 3 revisions") && snapshot.includes("Enter Rebase"),
        20_000,
      );
      session.writeRaw("\r");
      await harness.waitForSnapshot(
        session,
        (snapshot) =>
          op() !== before &&
          (snapshot.includes("Moved 3 revisions onto") ||
            snapshot.includes("3 revisions rebased.")),
        20_000,
      );
      expect(readBottomParents()).toEqual({
        c005: "c004",
        c004: "root",
        c003: "c002",
        c002: "c001",
        c001: "c004",
      });
      await session.press("escape");
      await harness.waitForSnapshot(
        session,
        (text) => !/Esc (Dismiss|Close|Cancel)/.test(text),
        10_000,
      );
      const afterMove = op();
      session.writeRaw("u");
      await harness.waitForSnapshot(session, (text) => text.includes("Enter Undo"), 15_000);
      session.writeRaw("\r");
      await harness.waitForSnapshot(
        session,
        (text) => op() !== afterMove && !text.includes("Enter Undo"),
        20_000,
      );
      expect(readBottomParents()).toEqual(beforeParents);
    } finally {
      session.close();
    }
  },
);

jjTest(
  "a marked revision rewritten just before R still moves with one Undo, and one made divergent refuses",
  async () => {
    const repo = createFastKeysTestRepo("fresh");
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--no-extensions"],
      cwd: repo.cwd,
      env: repo.env,
      cols: 120,
      rows: 40,
    });
    try {
      await session.waitForText(/one/, { timeout: 15_000 });
      await session.waitIdle();
      session.writeRaw(`${DOWN}m${DOWN}m`);
      await harness.waitForSnapshot(session, (text) => text.includes("2 selected"), 10_000);

      // Rewrite four uniquely externally, then refresh and press R + click two.
      repo.jj("describe", "-r", 'description(exact:"four\\n")', "-m", "fourrewritten");
      session.writeRaw("\x12");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("fourrewritten") && text.includes("2 selected"),
        15_000,
      );
      const afterRewrite = repo.operation();
      session.writeRaw(withClicksTest("R<click two>", await session.text({ trimEnd: true })));
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("Rebase · 2 revisions") && text.includes("Enter Rebase"),
        15_000,
      );
      session.writeRaw("\r");
      await harness.waitForSnapshot(
        session,
        (text) => repo.operation() !== afterRewrite && text.includes("Moved 2 revisions onto"),
        15_000,
      );
      expect(repo.shape()).toEqual({
        one: "root [one.txt]",
        two: "one [two.txt]",
        three: "two [three.txt]",
        fourrewritten: "two [four.txt]",
        five: "fourrewritten [five.txt]",
        "@": "three []",
      });
      await session.press("escape");
      await harness.waitForSnapshot(
        session,
        (text) => !/Esc (Dismiss|Close|Cancel)/.test(text),
        10_000,
      );
      const afterMove = repo.operation();
      session.writeRaw("u");
      await harness.waitForSnapshot(session, (text) => text.includes("Enter Undo"), 15_000);
      session.writeRaw("\r");
      await harness.waitForSnapshot(
        session,
        (text) =>
          repo.operation() !== afterMove &&
          !text.includes("Enter Undo") &&
          text.indexOf("five") < text.indexOf("fourrewritten") &&
          text.indexOf("fourrewritten") < text.indexOf("three"),
        15_000,
      );
      expect(repo.shape()).toEqual({
        one: "root [one.txt]",
        two: "one [two.txt]",
        three: "two [three.txt]",
        fourrewritten: "three [four.txt]",
        five: "fourrewritten [five.txt]",
        "@": "five []",
      });
      await session.waitIdle();

      // Now mark five and fourrewritten, rewrite fourrewritten into two divergent versions externally, refresh, and press R.
      session.writeRaw(
        withClicksTest(
          "<click five>m<click fourrewritten>m",
          await session.text({ trimEnd: true }),
        ),
      );
      await harness.waitForSnapshot(session, (text) => text.includes("2 selected"), 10_000);
      const beforeDiverge = repo.operation();
      repo.jj("describe", "-r", 'description(exact:"fourrewritten\\n")', "-m", "foursideA");
      repo.jj(
        "--at-op",
        beforeDiverge,
        "describe",
        "-r",
        'description(exact:"fourrewritten\\n")',
        "-m",
        "foursideB",
      );
      const afterDiverge = repo.operation();
      session.writeRaw("\x12");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("foursideA") && text.includes("foursideB"),
        15_000,
      );
      await session.waitIdle();
      session.writeRaw("R");
      const refused = await harness.waitForSnapshot(
        session,
        (text) => text.includes("unresolved") || text.includes("Enter Rebase"),
        15_000,
      );
      expect(refused).toContain("unresolved");
      expect(refused).not.toContain("Enter Rebase");
      expect(repo.operation()).toBe(afterDiverge);
    } finally {
      session.close();
    }
  },
);

const nativeTest = Bun.which("jj") && process.platform === "darwin" ? test : test.skip;

nativeTest(
  "Ctrl+R, m and e with command letters in one burst mark and edit only the chosen revisions",
  async () => {
    const repo = createFastKeysTestRepo("fresh");
    const before = repo.operation();
    const session = await harness.launchHunk({
      args: ["log", "::@", "--vcs", "jj", "--no-extensions"],
      cwd: repo.cwd,
      env: repo.env,
      cols: 120,
      rows: 40,
    });
    try {
      await session.waitForText(/one\b/, { timeout: 15_000 });
      await session.waitIdle();
      // Move onto "five", refresh, mark "five", step to "four", open e and type command letters qRnS.
      session.writeRaw(`${DOWN}\x12m${DOWN}i\x15four qRnS`);
      const screen = await harness.waitForSnapshot(
        session,
        (text) => text.includes("four qRnS") && text.includes("Enter Save"),
        15_000,
      );
      expect(screen).toContain("✓ ");
      expect(repo.operation()).toBe(before);
      await session.press("enter");
      for (let i = 0; i < 300 && repo.operation() === before; i++) await sleep(100);
      expect(repo.shape()).toEqual({
        one: BASE.one,
        two: BASE.two,
        three: BASE.three,
        "four qRnS": "three [four.txt]",
        five: "four qRnS [five.txt]",
        "@": "five []",
      });
    } finally {
      session.close();
    }
  },
);

nativeTest(
  "Ctrl+R, i, a summary and Enter in one burst save exactly that summary once",
  async () => {
    const repo = createFastKeysTestRepo("fresh");
    const session = await harness.launchHunk({
      args: ["log", "::@", "--vcs", "jj", "--no-extensions"],
      cwd: repo.cwd,
      env: repo.env,
      cols: 120,
      rows: 40,
    });
    try {
      await session.waitForText(/one\b/, { timeout: 15_000 });
      await session.waitIdle();
      const before = repo.operation();
      // "five" is under the working copy; "q", "R" and "S" are commands anywhere but in the field.
      // F10 comes while the save waits for its check, and opens no menu over it.
      session.writeRaw(`${DOWN}\x12i\x15five qRS\r\x1b[21~`);
      await harness.waitForSnapshot(
        session,
        (text) => repo.operation() !== before && !text.includes("Saving summary"),
        25_000,
      );
      expect(repo.shape()).toEqual({
        one: BASE.one,
        two: BASE.two,
        three: BASE.three,
        four: BASE.four,
        "five qRS": "four [five.txt]",
        "@": "five qRS []",
      });
      const saved = repo.operation();
      await sleep(1500);
      expect(repo.operation()).toBe(saved);
      const screen = await session.text();
      expect(screen).toContain("five qRS");
      expect(screen).not.toContain("Quit");
    } finally {
      session.close();
    }
  },
);
