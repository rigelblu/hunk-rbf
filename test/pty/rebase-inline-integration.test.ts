import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Session } from "tuistory";
import { createPtyHarness } from "./harness";

const harness = createPtyHarness();
const roots: string[] = [];
const jjTest = Bun.which("jj") ? test : test.skip;
setDefaultTimeout(60_000);
afterEach(async () => {
  await harness.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Build sibling native revisions with independent JJ and Hunk configuration. */
function createInlineRebaseTestRepo(view: "timeline" | "graph" | "jj" = "timeline") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-rebase-inline-")));
  roots.push(root);
  const config = join(root, "jj.toml");
  writeFileSync(
    config,
    '[user]\nname="Inline Tester"\nemail="inline@example.invalid"\n[signing]\nbehavior="drop"\n[revset-aliases]\n"immutable_heads()"="none()"\n',
  );
  const profile = join(root, "profile");
  mkdirSync(join(profile, "hunk"), { recursive: true });
  const hunkConfig = join(profile, "hunk", "config.toml");
  writeFileSync(
    hunkConfig,
    `history_view="${view}"\nhistory_auto_refresh=false\nprompt_save_view_preferences=false\n`,
  );
  const env = {
    JJ_CONFIG: config,
    JJ_CONFIG_TOML: undefined,
    JJ_EDITOR: undefined,
    EDITOR: undefined,
    VISUAL: undefined,
    XDG_CONFIG_HOME: profile,
  };
  const cwd = join(root, "repo");
  const run = (directory: string, args: string[]) => {
    const result = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd: directory,
      env: { ...process.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  run(root, ["git", "init", cwd]);
  const jj = (...args: string[]) => run(cwd, args);
  const identity = () =>
    jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      "@",
      "-T",
      'commit_id ++ " " ++ change_id',
    ).split(/\s+/) as [string, string];
  writeFileSync(join(cwd, "base.txt"), "base\n");
  jj("describe", "-m", "Inline base");
  jj("status");
  const base = identity();
  jj("new", "-r", base[0], "-m", "Inline source");
  writeFileSync(join(cwd, "source.txt"), "source\n");
  jj("status");
  const source = identity();
  jj("new", "-r", base[0], "-m", "Inline destination");
  writeFileSync(join(cwd, "destination.txt"), "destination\n");
  jj("status");
  const destination = identity();
  jj("bookmark", "create", "inline-target");
  jj("new", "-r", base[0], "-m", "Inline working copy");
  const operation = () =>
    jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
  const parents = (changeId: string) =>
    jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      `parents(change_id(${changeId}))`,
      "-T",
      'change_id ++ "\\n"',
    )
      .split(/\s+/)
      .filter(Boolean);
  return { cwd, env, jj, source, destination, operation, parents, hunkConfig };
}

/** Launch the compiled production candidate selected through HUNK_TEST_EXECUTABLE. */
async function launchInlineRebaseTest(
  f: ReturnType<typeof createInlineRebaseTestRepo>,
  cols: number,
  narrowQuery = false,
) {
  const session = await harness.launchHunk({
    args: [
      "log",
      ...(narrowQuery ? [`change_id(${f.source[1]})`] : ["--all"]),
      "--vcs",
      "jj",
      "--color",
      "always",
      "--no-extensions",
    ],
    cwd: f.cwd,
    env: f.env,
    cols,
    rows: 30,
  });
  await session.waitForText(/Inline source/, { timeout: 15_000 });
  return session;
}

/** Capture ordinary body cells independently of role marks and inserted annotation rows. */
function inlineRebaseTestBody(text: string, view: "timeline" | "graph" | "jj") {
  const lines = text.split("\n");
  const first = lines.findIndex((line) => line.includes("Inline source"));
  expect(first, text).toBeGreaterThanOrEqual(0);
  // The JJ view draws its metadata line above the description.
  const start = view === "jj" ? first - 1 : first;
  return lines.slice(start, start + (view === "jj" ? 3 : 2)).map((line) => line.slice(3));
}

/** Retain actual terminal text/cells and a rendered SVG when a dogfood capture directory is supplied. */
async function captureInlineRebaseTest(session: Session, label: string) {
  const directory = process.env.HUNK_REBASE_INLINE_CAPTURE_DIR;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  const data = session.getTerminalData();
  writeFileSync(join(directory, `${label}.txt`), await session.text());
  writeFileSync(join(directory, `${label}.json`), JSON.stringify(data));
  const { renderTerminalToSvg } = await import("ghostty-opentui/image");
  writeFileSync(join(directory, `${label}.svg`), renderTerminalToSvg(data));
}

/** Verify ordinary-history quit settles without relying on harness process termination. */
async function quitInlineRebaseTest(session: Session) {
  await session.press("q");
  expect(await session.waitForExit(5_000)).toBe(true);
  expect(session.exitInfo?.exitCode).toBe(0);
}

/** Enter the retained source visit without dispatching any native mutation. */
async function beginInlineRebaseTest(session: Session) {
  await session.click("Inline source");
  session.writeRaw("R");
  await session.waitForText(/Choose rebase sources/);
}

for (const cols of [80, 120])
  for (const view of ["timeline", "graph", "jj"] as const)
    jjTest(
      `inline Rebase honors selected ${view} graph/body/copy cells through Sources, destination and Find at ${cols}`,
      async () => {
        const f = createInlineRebaseTestRepo(view);
        const session = await launchInlineRebaseTest(f, cols);
        const config = readFileSync(f.hunkConfig, "utf8");
        const before = f.operation();
        const parents = f.parents(f.source[1]);
        try {
          const ordinary = await session.text();
          await captureInlineRebaseTest(session, `${view}-${cols}-ordinary`);
          const body = inlineRebaseTestBody(ordinary, view);
          /** Observe selected native metadata order, or unchanged ordinary Hunk body cells. */
          const assertActiveBody = (frame: string) => {
            if (view !== "jj") {
              expect(inlineRebaseTestBody(frame, view)).toEqual(body);
              return;
            }
            const lines = frame.split("\n");
            const titleRow = lines.findIndex((line) => line.includes("Inline source"));
            expect(titleRow, frame).toBeGreaterThan(0);
            expect(lines[titleRow - 1], frame).toContain("<< move >>");
            expect(lines[titleRow - 1]).toContain(f.source[1].slice(0, 8));
            expect(lines[titleRow - 1]).not.toContain("Inline source");
            expect(lines[titleRow - 1]).toContain("⧉");
            // Rebase adds only its label: the lines are otherwise those of ordinary history.
            // Only the label opening line 1 is dropped; one anywhere else stays and fails.
            const unlabeled = (line: string, index: number) =>
              (index === 0
                ? line.slice(3).replace(/^([\s│○●├─╯|]*)<< move >> /u, "$1")
                : line.slice(3)
              )
                .replace(/\s+/gu, " ")
                .trim();
            expect(lines.slice(titleRow - 1, titleRow + 2).map(unlabeled)).toEqual(
              body.map((line) => line.replace(/\s+/gu, " ").trim()),
            );
          };
          expect(body[0]).toContain(f.source[1].slice(0, 8));
          if (view === "jj") {
            expect(body[0]).toContain("inline");
            expect(body[1]).toContain("Inline source");
          } else {
            expect(body[0]!.indexOf("Inline source")).toBeLessThan(
              body[0]!.indexOf(f.source[1].slice(0, 8)),
            );
            expect(body[1]).toContain("inline");
          }
          await beginInlineRebaseTest(session);
          await captureInlineRebaseTest(session, `${view}-${cols}-sources`);
          assertActiveBody(await session.text());
          await session.press("enter");
          await session.waitForText(/o \[Onto\]/);
          await session.click("Inline destination");
          await captureInlineRebaseTest(session, `${view}-${cols}-destination`);
          let ready = await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
          assertActiveBody(ready);
          await captureInlineRebaseTest(session, `${view}-${cols}-ready`);
          expect(ready).toContain("<< onto >>");
          expect(ready).not.toContain("Confirm rebase");
          session.writeRaw("F");
          const find = await session.waitForText(/Find rebase destination/);
          await captureInlineRebaseTest(session, `${view}-${cols}-find`);
          assertActiveBody(find);
          await session.press("escape");
          ready = await session.waitForText(/Enter Rebase/);
          assertActiveBody(ready);
          await session.press("escape");
          const restored = await harness.waitForSnapshot(
            session,
            (text) =>
              text.includes("Inline source") &&
              !text.includes("Scope: Revisions") &&
              !text.includes("<< onto >>"),
          );
          expect(inlineRebaseTestBody(restored, view)).toEqual(body);
          expect(readFileSync(f.hunkConfig, "utf8")).toBe(config);
          expect(f.operation()).toBe(before);
          expect(f.parents(f.source[1])).toEqual(parents);
          await quitInlineRebaseTest(session);
        } finally {
          session.close();
        }
      },
    );

for (const cols of [80, 120])
  for (const placement of ["onto", "after", "before"] as const)
    jjTest(
      `ready inline ${placement} Enter dispatches one native Rebase without confirmation/details at ${cols}`,
      async () => {
        const f = createInlineRebaseTestRepo();
        const session = await launchInlineRebaseTest(f, cols);
        try {
          await beginInlineRebaseTest(session);
          await session.press("enter");
          await session.waitForText(/o \[Onto\]/);
          await session.click("Inline destination");
          session.writeRaw(placement === "onto" ? "o" : placement === "after" ? "A" : "B");
          const ready = await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
          expect(ready).toContain(`<< ${placement} >>`);
          expect(ready).not.toContain("Confirm rebase");
          expect(ready).not.toContain("Details");
          await session.press("enter");
          const result = await session.waitForText(/Rebased\./, { timeout: 25_000 });
          await captureInlineRebaseTest(session, `${placement}-${cols}-post-apply`);
          expect(result).not.toContain("Confirm rebase");
          expect(result).not.toContain("Details");
          expect(result).not.toContain("History refreshed.");
          const child = placement === "before" ? f.destination[1] : f.source[1];
          const parent = placement === "before" ? f.source[1] : f.destination[1];
          expect(f.parents(child)).toEqual([parent]);
          expect(
            f
              .jj(
                "--ignore-working-copy",
                "op",
                "log",
                "--no-graph",
                "-n",
                "5",
                "-T",
                'description ++ "\\n"',
              )
              .split("\n")
              .filter((line) => line.startsWith("rebase ")),
          ).toHaveLength(1);
          await session.press("escape");
          await harness.waitForSnapshot(
            session,
            (text) => text.includes("Inline source") && !text.includes("Rebased."),
          );
          await quitInlineRebaseTest(session);
        } finally {
          session.close();
        }
      },
    );

for (const cols of [80, 120])
  jjTest(`Find chooses an exact off-view inline target without executing at ${cols}`, async () => {
    const f = createInlineRebaseTestRepo();
    const session = await launchInlineRebaseTest(f, cols, true);
    const before = f.operation();
    try {
      await beginInlineRebaseTest(session);
      await session.press("enter");
      await session.waitForText(/o \[Onto\]/);
      session.writeRaw("F");
      await session.waitForText(/Find rebase destination/);
      session.writeRaw("inline-target");
      await session.press("enter");
      await session.waitForText(/Enter Choose/, { timeout: 20_000 });
      await session.press("enter");
      const ready = await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
      await captureInlineRebaseTest(session, `off-view-${cols}-ready`);
      expect(ready).toContain("not in view");
      expect(ready).toContain(f.destination[1].slice(0, 8));
      expect(ready).toContain(`change_id(${f.source[1]})`);
      expect(ready).not.toContain("Confirm rebase");
      expect(f.operation()).toBe(before);
      await session.press("escape");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("Inline source") && !text.includes("Scope: Revisions"),
      );
      await quitInlineRebaseTest(session);
    } finally {
      session.close();
    }
  });

/** Read the message window that acknowledges one paging input before another is sent. */
function inlineMessageRangeTest(text: string) {
  return text.match(/PgUp\/PgDn Messages · \d+–\d+\/\d+/)?.[0];
}

jjTest(
  "33-column native Rebase bounds full focus and long pending-path messages without a hidden write",
  async () => {
    const f = createInlineRebaseTestRepo("jj");
    const session = await launchInlineRebaseTest(f, 80);
    const pendingDirectory = join(f.cwd, "pending", "x".repeat(22));
    mkdirSync(pendingDirectory, { recursive: true });
    for (let index = 0; index < 8; index++)
      writeFileSync(join(pendingDirectory, `file-${index}.ts`), `pending ${index}\n`);
    const parents = f.parents(f.source[1]);
    const rebaseCount = () =>
      f
        .jj(
          "--ignore-working-copy",
          "op",
          "log",
          "--no-graph",
          "-n",
          "20",
          "-T",
          'description ++ "\n"',
        )
        .split("\n")
        .filter((line) => line.startsWith("rebase ")).length;
    const count = rebaseCount();
    try {
      await beginInlineRebaseTest(session);
      await session.press("enter");
      await session.waitForText(/o \[Onto\]/);
      await session.click("Inline destination");
      await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
      session.resize({ cols: 33, rows: 14 });
      const bounded = await session.waitForText(/Resize to continue\./);
      expect(bounded).toContain("Esc Cancel");
      expect(bounded).not.toContain("Enter Rebase");
      await captureInlineRebaseTest(session, "jj-33x14-resize-guard");
      await session.press("enter");
      expect(rebaseCount()).toBe(count);
      session.resize({ cols: 33, rows: 18 });
      const ready18 = await session.waitForText(/Enter Rebase/);
      const focus18 = ready18.split("\n");
      const target18 = focus18.findIndex(
        (line) => line.includes(f.destination[1].slice(0, 8)) && line.includes("⧉"),
      );
      const indicator18 = focus18.findIndex((line) => line.includes("PgUp/PgDn"));
      expect(target18, ready18).toBeGreaterThanOrEqual(3);
      const caption18 = focus18.slice(target18 - 3, target18).join(" ");
      expect(caption18).toContain("<< onto >>");
      expect(caption18).toContain(f.source[1].slice(0, 8));
      expect(caption18).toContain(f.destination[1].slice(0, 8));
      expect(focus18[target18 + 1], ready18).toContain("Inline destination");
      expect(focus18[target18], ready18).toContain("inline");
      expect(target18 + 2, ready18).toBeLessThan(indicator18);
      expect(ready18).toContain("Esc Cancel");
      expect(focus18.length).toBeLessThanOrEqual(19);
      await captureInlineRebaseTest(session, "jj-33x18-long-preview-ready");
      expect(rebaseCount()).toBe(count);
      session.resize({ cols: 33, rows: 22 });
      await harness.waitForSnapshot(
        session,
        (text) =>
          text.includes("Enter Rebase") &&
          text.includes("Esc Cancel") &&
          text.includes("file-0.ts") &&
          text.includes("file-1.ts") &&
          inlineMessageRangeTest(text)?.startsWith("PgUp/PgDn Messages · 1–") === true &&
          text.split("\n").length > 19,
      );
      const seen = new Set<string>();
      let previousMessageRange: string | undefined;
      for (let page = 0; page < 24 && seen.size < 8; page++) {
        // PTY idleness can expose the previous or partially painted frame while paging settles.
        const text = await harness.waitForSnapshot(session, (frame) => {
          const range = inlineMessageRangeTest(frame);
          return (
            range !== undefined &&
            range !== previousMessageRange &&
            frame.includes("Enter Rebase") &&
            frame.includes("Esc Cancel")
          );
        });
        previousMessageRange = inlineMessageRangeTest(text);
        const lines = text.split("\n");
        const target = lines.findIndex(
          (line) => line.includes(f.destination[1].slice(0, 8)) && line.includes("⧉"),
        );
        const indicator = lines.findIndex((line) => line.includes("PgUp/PgDn"));
        expect(target, text).toBeGreaterThanOrEqual(0);
        expect(lines[target]!.slice(0, 3)).toContain(">");
        expect(lines[target + 1], text).toContain("Inline destination");
        expect(lines[target], text).toContain("inline");
        expect(target + 2, text).toBeLessThan(indicator);
        expect(text).toContain("Enter Rebase");
        expect(text).toContain("Esc Cancel");
        for (let index = 0; index < 8; index++)
          if (text.includes(`file-${index}.ts`)) seen.add(`file-${index}.ts`);
        if (page === 0) await captureInlineRebaseTest(session, "jj-33x22-long-preview-first");
        if (seen.size < 8) await session.press("pagedown");
      }
      expect(seen.size).toBe(8);
      await captureInlineRebaseTest(session, "jj-33x22-long-preview-last");
      await session.press("pageup");
      expect(rebaseCount()).toBe(count);
      expect(f.parents(f.source[1])).toEqual(parents);
      await session.press("escape");
      await harness.waitForSnapshot(
        session,
        (text) => !text.includes("Scope: Revisions") && !text.includes("Enter Rebase"),
      );
      await quitInlineRebaseTest(session);
    } finally {
      session.close();
    }
  },
);
