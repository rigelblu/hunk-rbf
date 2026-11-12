import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import type { Session } from "tuistory";
import { StyleFlags } from "ghostty-opentui";
import { resolveTheme } from "../../packages/hunk/src/ui/themes";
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
function createInlineRebaseTestRepo(
  view: "timeline" | "graph" | "jj" = "timeline",
  options?: { duplicateSource?: boolean; bookmarkOnDup?: boolean },
) {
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
  jj("new", "-r", base[0], "-m", "Inline destination");
  writeFileSync(join(cwd, "destination.txt"), "destination\n");
  jj("status");
  const destination = identity();
  jj("bookmark", "create", "inline-target");
  jj("new", "-r", base[0], "-m", "Inline source");
  if (options?.duplicateSource) {
    writeFileSync(join(cwd, "destination.txt"), "destination\n");
    if (options?.bookmarkOnDup) {
      jj("bookmark", "create", "dup-bookmark");
    }
  } else {
    writeFileSync(join(cwd, "source.txt"), "source\n");
  }
  jj("status");
  const source = identity();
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
  const raw = (args: string[]) => {
    const result = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      status: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  };
  return { cwd, env, jj, raw, source, destination, operation, parents, hunkConfig };
}

/** Launch the compiled production candidate selected through HUNK_TEST_EXECUTABLE. */
async function launchInlineRebaseTest(
  f: ReturnType<typeof createInlineRebaseTestRepo>,
  cols: number,
  narrowQuery = false,
  allQuery = true,
  extraArgs: string[] = [],
) {
  const session = await harness.launchHunk({
    args: [
      "log",
      ...(narrowQuery ? [`change_id(${f.source[1]})`] : allQuery ? ["--all"] : []),
      "--vcs",
      "jj",
      "--color",
      "always",
      "--no-extensions",
      ...extraArgs,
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
  await session.waitForText(/This is the source\. Pick another revision as the destination\./);
}

/** Inspect row background by text to verify highlight attribution by style. */
function getRowBackground(session: Session, text: string): string | null | undefined {
  const line = session.getTerminalData().lines.find((l) =>
    l.spans
      .map((s) => s.text)
      .join("")
      .includes(text),
  );
  return line?.spans.find((s) => s.text.includes(text))?.bg ?? line?.spans[0]?.bg;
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
              // `<< move >>` opens the source's first line; the ID column and line 2 hold still.
              const active = inlineRebaseTestBody(frame, view);
              expect(active[0], frame).toMatch(/^[\s│○●◆@├─╮╯╰|~]*<< move >> Inline source/u);
              expect(active[0]!.indexOf(f.source[1].slice(0, 8))).toBe(
                body[0]!.indexOf(f.source[1].slice(0, 8)),
              );
              expect(active[1]).toBe(body[1]);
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
        // Built-in Rebase marks its destination with the caption alone, never a `>` gutter mark.
        expect(lines[target]!.slice(0, 3)).not.toContain(">");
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

function normalizedFrame(text: string) {
  return text
    .replace(/^\n/u, "")
    .split("\n")
    .map((line) =>
      line.replace(/\b(?:just now|\d+ (?:seconds?|minutes?|hours?) ago)\b/gu, "AGE").trimEnd(),
    )
    .join("\n");
}

describe("hk-46.4 A12 single-source admission and plural selection refusal", () => {
  for (const view of ["timeline", "graph", "jj"] as const)
    jjTest(
      `R with no selection opens destination directly with source caption in ${view}`,
      async () => {
        const f = createInlineRebaseTestRepo(view);
        const session = await launchInlineRebaseTest(f, 80);
        const before = f.operation();
        try {
          await session.click("Inline source");
          session.writeRaw("R");
          const ready = await session.waitForText(
            /This is the source\. Pick another revision as the destination\./,
          );
          expect(ready).toContain(
            `<< onto >> rebase revisions ${f.source[1].slice(0, 8)} onto ${f.source[1].slice(0, 8)}`,
          );
          expect(ready).toContain("✓");
          expect(ready).toContain("F Find · Esc Cancel");
          expect(ready).not.toContain("Enter Rebase");
          expect(ready).not.toContain("Choose rebase sources");
          expect(ready).not.toContain("Space");
          expect(ready).not.toContain("Inspect");
          expect(ready).not.toContain("Continue");
          expect(f.operation()).toBe(before);
          await session.press("escape");
          await harness.waitForSnapshot(
            session,
            (text) => !text.includes("This is the source") && text.includes("Inline source"),
          );
          expect(f.operation()).toBe(before);
          await quitInlineRebaseTest(session);
        } finally {
          session.close();
        }
      },
    );

  jjTest(
    "m on source, Down to destination, R opens destination with source and target in caption",
    async () => {
      const f = createInlineRebaseTestRepo();
      const session = await launchInlineRebaseTest(f, 80);
      const before = f.operation();
      try {
        await session.click("Inline source");
        session.writeRaw("m");
        await session.waitForText(/1 selected/);
        // Highlight Inline working copy as the pre-R row
        await session.click("Inline working copy");
        const beforeR = normalizedFrame(await session.text());
        const preRRowBg = getRowBackground(session, "Inline working copy");
        const preRSourceBg = getRowBackground(session, "Inline source");
        const preRDestBg = getRowBackground(session, "Inline destination");
        expect(preRRowBg).toBeDefined();
        expect(preRRowBg).not.toBe(preRSourceBg);
        expect(preRRowBg).not.toBe(preRDestBg);

        session.writeRaw("R");
        const initial = await session.waitForText(
          /This is the source\. Pick another revision as the destination\./,
        );
        expect(initial).toContain(
          `<< onto >> rebase revisions ${f.source[1].slice(0, 8)} onto ${f.source[1].slice(0, 8)}`,
        );
        expect(initial).toContain("✓");
        expect(initial).not.toContain("Choose rebase sources");
        // Pick a destination (Inline destination) that is neither the pre-R row (Inline working copy) nor the source (Inline source)
        await session.click("Inline destination");
        const ready = await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
        expect(ready).toContain(f.source[1].slice(0, 8));
        expect(ready).toContain(f.destination[1].slice(0, 8));
        expect(ready).toContain("Enter Rebase");
        expect(ready).not.toContain("Choose rebase sources");
        expect(f.operation()).toBe(before);
        await session.press("escape");
        await harness.waitForSnapshot(
          session,
          (text) => !text.includes("Enter Rebase") && text.includes("Inline source"),
        );
        const afterEsc = normalizedFrame(await session.text());
        expect(afterEsc).toBe(beforeR);
        expect(afterEsc).toContain("Selected");
        expect(afterEsc).toContain("1 selected");
        const afterEscWcBg = getRowBackground(session, "Inline working copy");
        const afterEscSourceBg = getRowBackground(session, "Inline source");
        const afterEscDestBg = getRowBackground(session, "Inline destination");
        expect(afterEscWcBg).toBe(preRRowBg);
        expect(afterEscWcBg).not.toBe(afterEscSourceBg);
        expect(afterEscWcBg).not.toBe(afterEscDestBg);

        // Highlight the source after Esc: m Unselect and Selected are still on the source
        await session.click("Inline source");
        const sourceAfterEsc = await session.waitForText(/m Unselect/, { timeout: 5_000 });
        expect(sourceAfterEsc).toContain("Selected");
        expect(sourceAfterEsc).toContain("1 selected");

        // Now run a real Rebase on the normal fixture: Selected and m Unselect are gone from the moved row
        session.writeRaw("R");
        await session.waitForText(
          /This is the source\. Pick another revision as the destination\./,
        );
        await session.click("Inline destination");
        await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
        await session.press("enter");
        await session.waitForText(/Rebased\./, { timeout: 25_000 });
        await session.press("escape");
        const afterRebase = await session.waitForText(/No explicit selection/, { timeout: 5_000 });
        expect(afterRebase).toContain("Inline source");
        expect(afterRebase).toContain("m Select");
        expect(afterRebase).not.toContain("m Unselect");
        expect(afterRebase).not.toContain("Selected");
        expect(afterRebase).not.toContain("1 selected");
        await quitInlineRebaseTest(session);
      } finally {
        session.close();
      }
    },
  );

  jjTest(
    "two m marks refuse with M notice, leaving labels visible and restoring highlight on Esc",
    async () => {
      const f = createInlineRebaseTestRepo();
      const session = await launchInlineRebaseTest(f, 80);
      const before = f.operation();
      try {
        await session.click("Inline source");
        session.writeRaw("m");
        await session.waitForText(/1 selected/);
        await session.press("down");
        session.writeRaw("m");
        await session.waitForText(/2 selected/);
        const beforeRefusal = normalizedFrame(await session.text());
        const preRDestBg = getRowBackground(session, "Inline destination");
        const preRSourceBg = getRowBackground(session, "Inline source");
        expect(preRDestBg).toBeDefined();
        expect(preRDestBg).not.toBe(preRSourceBg);

        session.writeRaw("R");
        const refusal = await session.waitForText(/Rebase · Result/);
        expect(refusal).toContain(
          "Rebase moves one revision. Keep one selected or clear the selection with M.",
        );
        expect(refusal).toContain("Esc Close");
        expect(refusal).toContain("Selected");
        expect(f.operation()).toBe(before);
        await session.press("escape");
        await harness.waitForSnapshot(
          session,
          (text) => !text.includes("Rebase · Result") && text.includes("Inline source"),
        );
        const afterRefusalClose = normalizedFrame(await session.text());
        expect(afterRefusalClose).toBe(beforeRefusal);
        expect(f.operation()).toBe(before);
        const afterEscDestBg = getRowBackground(session, "Inline destination");
        const afterEscSourceBg = getRowBackground(session, "Inline source");
        expect(afterEscDestBg).toBe(preRDestBg);
        expect(afterEscSourceBg).toBe(preRSourceBg);
        expect(afterEscDestBg).not.toBe(afterEscSourceBg);
        await quitInlineRebaseTest(session);
      } finally {
        session.close();
      }
    },
  );

  jjTest("Shift-down range selection refuses naming Esc with op log unchanged", async () => {
    const f = createInlineRebaseTestRepo();
    const session = await launchInlineRebaseTest(f, 80, false, false);
    const before = f.operation();
    try {
      await session.click("Inline source");
      session.writeRaw("v");
      await session.waitForText(/Review range: 1/, { timeout: 5_000 });
      await session.press("down");
      await session.waitForText(/Review range: 2/, { timeout: 5_000 });
      session.writeRaw("R");
      const refusal = await session.waitForText(/Rebase · Result/);
      expect(refusal).toContain(
        "Rebase moves one revision. Keep one selected or clear the range with Esc.",
      );
      expect(refusal).toContain("Esc Close");
      expect(f.operation()).toBe(before);
      await session.press("escape");
      await harness.waitForSnapshot(
        session,
        (text) => !text.includes("Rebase · Result") && text.includes("Inline source"),
      );
      expect(f.operation()).toBe(before);
      await quitInlineRebaseTest(session);
    } finally {
      session.close();
    }
  });

  jjTest("mixed marks and range refuse naming M and Esc with op log unchanged", async () => {
    const f = createInlineRebaseTestRepo();
    const session = await launchInlineRebaseTest(f, 80, false, false);
    const before = f.operation();
    try {
      await session.click("Inline source");
      session.writeRaw("m");
      await session.waitForText(/1 selected/);
      await session.press("down");
      session.writeRaw("v");
      await session.waitForText(/Review range: 1/, { timeout: 5_000 });
      await session.press("down");
      await session.waitForText(/Review range: 2/, { timeout: 5_000 });
      session.writeRaw("R");
      const refusal = await session.waitForText(/Rebase · Result/);
      expect(refusal.replace(/\s+/g, " ")).toContain(
        "Rebase moves one revision. Keep one selected or clear the selection with M and Esc.",
      );
      expect(refusal).toContain("Esc Close");
      expect(f.operation()).toBe(before);
      await session.press("escape");
      await harness.waitForSnapshot(
        session,
        (text) => !text.includes("Rebase · Result") && text.includes("Inline source"),
      );
      expect(f.operation()).toBe(before);
      await quitInlineRebaseTest(session);
    } finally {
      session.close();
    }
  });
});

describe("hk-46.4 A13 conditional keep-or-drop on empty source", () => {
  jjTest("ordinary fixture does not show e keep-or-drop line and s is inert", async () => {
    const f = createInlineRebaseTestRepo();
    const session = await launchInlineRebaseTest(f, 80);
    try {
      await beginInlineRebaseTest(session);
      await session.click("Inline destination");
      const ready = await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
      expect(ready).not.toContain("Let it leave history");
      expect(ready).not.toContain("Keep it in history");
      const beforePress = await session.text();
      session.writeRaw("s");
      await session.waitIdle();
      await Bun.sleep(50);
      expect(await session.text()).toBe(beforePress);
      session.writeRaw("e");
      await session.waitIdle();
      await Bun.sleep(50);
      expect(await session.text()).toBe(beforePress);
      await session.press("escape");
      await quitInlineRebaseTest(session);
    } finally {
      session.close();
    }
  });

  jjTest("emptied fixture toggles keep-or-drop on click with leave warning", async () => {
    const f = createInlineRebaseTestRepo("timeline", {
      duplicateSource: true,
      bookmarkOnDup: true,
    });
    const session = await launchInlineRebaseTest(f, 80);
    try {
      await session.click("Inline source");
      session.writeRaw("R");
      await session.waitForText(/This is the source\. Pick another revision as the destination\./);
      await session.click("Inline destination");
      await session.waitForText(/e Let it leave history/, { timeout: 20_000 });
      expect(await session.text()).toContain("will become empty and will stay in history");
      await session.click("Let it leave history");
      const toggledOn = await session.waitForText(/e Keep it in history/, { timeout: 5_000 });
      expect(toggledOn).toContain("will leave history in this rebase.");
      await session.click("Keep it in history");
      const toggledOff = await session.waitForText(/e Let it leave history/, { timeout: 5_000 });
      expect(toggledOff).toContain("will become empty and will stay in history");
      await session.press("escape");
      await quitInlineRebaseTest(session);
    } finally {
      session.close();
    }
  });

  jjTest("on emptied fixture B Before on destination shows no e row", async () => {
    const f = createInlineRebaseTestRepo("timeline", {
      duplicateSource: true,
      bookmarkOnDup: true,
    });
    const session = await launchInlineRebaseTest(f, 80);
    try {
      await session.click("Inline source");
      session.writeRaw("R");
      await session.waitForText(/This is the source\. Pick another revision as the destination\./);
      await session.click("Inline destination");
      await session.waitForText(/e Let it leave history/, { timeout: 20_000 });
      // Switch placement to Before: destination becomes empty under Before, not the source
      session.writeRaw("B");
      await session.waitForText(/<< before >> rebase revisions/, { timeout: 20_000 });
      await session.waitForText(/B \[Before\]/, { timeout: 20_000 });
      const ready = await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
      expect(ready).toContain("Enter Rebase");
      expect(ready).not.toContain("Let it leave history");
      expect(ready).not.toContain("Keep it in history");
      await session.press("escape");
      await quitInlineRebaseTest(session);
    } finally {
      session.close();
    }
  });

  jjTest(
    "emptied fixture shows e toggle above placements, e toggles stay/leave, s inert, and --skip-emptied passed only when on",
    async () => {
      const f = createInlineRebaseTestRepo("timeline", {
        duplicateSource: true,
        bookmarkOnDup: true,
      });
      const realJj = Bun.which("jj")!;
      const shimDir = join(f.cwd, "..", "rebase-empty-shim");
      mkdirSync(shimDir, { recursive: true });
      const dispatches = join(shimDir, "dispatches.jsonl");
      const shim = join(shimDir, "jj");
      writeFileSync(
        shim,
        `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("rebase") && !args.includes("--no-integrate-operation")) {
  appendFileSync(${JSON.stringify(dispatches)}, JSON.stringify(args) + "\\n");
}
const child = Bun.spawn([${JSON.stringify(realJj)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
`,
      );
      chmodSync(shim, 0o755);
      const gatedFixture = {
        ...f,
        env: { ...f.env, PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}` },
      };

      // First session: toggle on (e pressed), verify warning + bookmark note + --skip-emptied passed
      const session = await launchInlineRebaseTest(gatedFixture, 80);
      try {
        await session.click("Inline source");
        session.writeRaw("R");
        await session.waitForText(
          /This is the source\. Pick another revision as the destination\./,
        );
        await session.click("Inline destination");
        let ready = await session.waitForText(/will become empty and will stay in history\./, {
          timeout: 20_000,
        });
        expect(ready).toContain("e Let it leave history");
        expect(ready).not.toContain("Keep it in history");

        // Press s: does nothing
        session.writeRaw("s");
        await session.waitIdle();
        await Bun.sleep(50);
        expect(await session.text()).toContain("e Let it leave history");
        expect(await session.text()).not.toContain("e Keep it in history");

        // Press e: flips to leave warning and Keep it in history
        session.writeRaw("e");
        ready = await session.waitForText(/will leave history in this rebase\./, {
          timeout: 20_000,
        });
        expect(ready).toContain("Bookmark dup-bookmark will move.");
        expect(ready).toContain("e Keep it in history");

        // Press e again: flips back
        session.writeRaw("e");
        ready = await session.waitForText(/will become empty and will stay in history\./, {
          timeout: 20_000,
        });
        expect(ready).toContain("e Let it leave history");

        // Flip back to on and dispatch
        session.writeRaw("e");
        await session.waitForText(/e Keep it in history/, { timeout: 20_000 });
        await session.press("enter");
        // Result notice for emptied/abandoned source
        await session.waitForText(/abandoned|moved/, { timeout: 25_000 });

        // Verify native invocation had --skip-emptied
        const logged = readFileSync(dispatches, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[]);
        expect(
          logged.some((args) => args.includes("rebase") && args.includes("--skip-emptied")),
        ).toBe(true);

        await session.press("escape");
        await quitInlineRebaseTest(session);

        // Verify native effect via real jj readback: duplicated source is abandoned (not in history)
        const byChangeId = f.raw(["log", "-r", `change_id(${f.source[1]})`, "-T", "description"]);
        expect(byChangeId.stdout.toString().trim()).toBe("");

        const byBookmark = f.raw(["log", "-r", "dup-bookmark", "-T", "description"]);
        expect(byBookmark.stdout.toString()).not.toContain("Inline source");

        const byDescription = f.raw(["log", "-r", "description('Inline source')"]);
        expect(byDescription.stdout.toString().trim()).toBe("");
      } finally {
        session.close();
      }
    },
  );

  jjTest(
    "emptied fixture with e toggle left off does NOT pass --skip-emptied and source stays empty",
    async () => {
      const f = createInlineRebaseTestRepo("timeline", {
        duplicateSource: true,
        bookmarkOnDup: true,
      });
      const realJj = Bun.which("jj")!;
      const shimDir = join(f.cwd, "..", "rebase-empty-off-shim");
      mkdirSync(shimDir, { recursive: true });
      const dispatches = join(shimDir, "dispatches.jsonl");
      const shim = join(shimDir, "jj");
      writeFileSync(
        shim,
        `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("rebase") && !args.includes("--no-integrate-operation")) {
  appendFileSync(${JSON.stringify(dispatches)}, JSON.stringify(args) + "\\n");
}
const child = Bun.spawn([${JSON.stringify(realJj)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
`,
      );
      chmodSync(shim, 0o755);
      const gatedFixture = {
        ...f,
        env: { ...f.env, PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}` },
      };

      const session = await launchInlineRebaseTest(gatedFixture, 80);
      try {
        await session.click("Inline source");
        session.writeRaw("R");
        await session.waitForText(
          /This is the source\. Pick another revision as the destination\./,
        );
        await session.click("Inline destination");
        await session.waitForText(/will become empty and will stay in history\./, {
          timeout: 20_000,
        });
        expect(await session.text()).toContain("e Let it leave history");

        // Leave e off (default), press enter to dispatch
        await session.press("enter");
        await session.waitForText(
          /empty commits, which were kept|Rebase · Result|1 revision rebased/,
          { timeout: 25_000 },
        );

        // Verify native invocation did NOT have --skip-emptied
        const logged = readFileSync(dispatches, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[]);
        expect(
          logged.some((args) => args.includes("rebase") && args.includes("--skip-emptied")),
        ).toBe(false);

        await session.press("escape");
        await quitInlineRebaseTest(session);

        // Verify native effect via real jj readback: duplicated source is kept in history and marked empty
        const readback = f.raw([
          "log",
          "-r",
          "dup-bookmark",
          "-T",
          "description ++ ' [empty=' ++ empty ++ '] '",
        ]);
        expect(readback.status).toBe(0);
        expect(readback.stdout).toContain("Inline source");
        expect(readback.stdout).toContain("[empty=true]");
      } finally {
        session.close();
      }
    },
  );
});

/**
 * Count how many times the terminal received an OSC 52 copy of one exact text: a `⧉` click
 * copies the full change ID, `y` the commit ID.
 */
function inlineCopyTestCount(session: Session, revisionId: string) {
  return session.getRawOutput().split(Buffer.from(revisionId).toString("base64")).length - 1;
}

/** Wait for one more OSC 52 copy of an exact text; a dropped click stays a failure. */
async function waitForInlineCopyTest(session: Session, revisionId: string, count: number) {
  const start = Date.now();
  while (inlineCopyTestCount(session, revisionId) < count) {
    if (Date.now() - start > 5_000) throw new Error(`No OSC 52 copy of ${revisionId}`);
    await Bun.sleep(30);
  }
}

/** Click the `⧉` after one change ID, found by the ID, never by subject. */
async function clickInlineCopyTest(session: Session, changeId: string, from = "") {
  // Screen rows start after the snapshot's leading newline.
  const lines = (await session.text()).replace(/^\n/, "").split("\n");
  const y = lines.findIndex(
    (line) => line.includes(from) && line.includes(changeId) && line.includes("⧉"),
  );
  expect(y, lines.join("\n")).toBeGreaterThanOrEqual(0);
  const x = lines[y]!.indexOf("⧉", lines[y]!.indexOf(changeId));
  expect(x).toBeGreaterThan(0);
  await session.clickAt(x, y);
}

describe("hk-46.5 A14 copy during Rebase names the ID and never moves the destination", () => {
  for (const view of ["timeline", "graph", "jj"] as const)
    jjTest(`${view} row ⧉ and y copy in the destination step`, async () => {
      const f = createInlineRebaseTestRepo(view);
      // The session runs `--theme nord`, so the expected colors come from that theme.
      const session = await launchInlineRebaseTest(f, 80, false, true, ["--theme", "nord"]);
      const nord = resolveTheme("nord", null);
      const before = f.operation();
      const parents = f.parents(f.source[1]);
      const source = f.source[1].slice(0, 8);
      const destination = f.destination[1].slice(0, 8);
      const base = "Rebase · 1 source · Scope: Revisions";
      const rebaseLine = (text: string) =>
        text
          .split("\n")
          .find((line) => line.includes("Rebase · "))
          ?.trim();
      try {
        await beginInlineRebaseTest(session);
        await session.click("Inline destination");
        const ready = await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
        const caption = ready.split("\n").find((line) => line.includes("rebase revisions"));
        expect(caption, ready).toContain(`${source} onto ${destination}`);
        await clickInlineCopyTest(session, source);
        await waitForInlineCopyTest(session, f.source[1], 1);
        let text = await harness.waitForSnapshot(
          session,
          (frame) => rebaseLine(frame) === `${base} · Copied ${source}`,
        );
        expect(text.split("\n").find((line) => line.includes("rebase revisions"))).toBe(caption);
        expect(text).toContain("Enter Rebase");
        expect(text).not.toContain("This is the source");
        if (view === "timeline") {
          // Read settled cells: a bold base in the text color, then muted, regular words.
          await session.waitIdle();
          const line = session
            .getTerminalData()
            .lines.find((entry) => entry.spans.some((span) => span.text.includes("Rebase · ")))!;
          const hex = (color: string | null | undefined) => color?.toLowerCase();
          const baseSpan = line.spans.find((span) => span.text.includes("Scope: Revisions"))!;
          const suffixSpan = line.spans.find((span) => span.text.includes("Copied"))!;
          expect(baseSpan.text.trim()).toBe(base);
          expect(baseSpan.flags & StyleFlags.BOLD).toBe(StyleFlags.BOLD);
          expect(hex(baseSpan.fg)).toBe(hex(nord.text));
          expect(suffixSpan.text.trimEnd()).toBe(` · Copied ${source}`);
          expect(suffixSpan.flags & StyleFlags.BOLD).toBe(0);
          expect(hex(suffixSpan.fg)).toBe(hex(nord.muted));
        }
        // Without other input the words end on their own.
        text = await harness.waitForSnapshot(session, (frame) => rebaseLine(frame) === base, 5_000);
        expect(text).toContain("Enter Rebase");
        session.writeRaw("y");
        await waitForInlineCopyTest(session, f.destination[0], 1);
        text = await harness.waitForSnapshot(
          session,
          // `y` copies the commit ID and says so.
          (frame) =>
            rebaseLine(frame) === `${base} · Copied commit ${f.destination[0].slice(0, 8)}`,
        );
        expect(text.split("\n").find((line) => line.includes("rebase revisions"))).toBe(caption);
        // A Cancel click right after a copy restores ordinary history with no copy words. The
        // jj reads wait until after this check, so a stray footer notice can't expire unseen.
        await session.click("Cancel");
        await harness.waitForSnapshot(
          session,
          (frame) => frame.includes("Inline source") && !frame.includes("Scope: Revisions"),
        );
        // Read a settled frame: a footer notice may paint a moment after history returns.
        await session.waitIdle();
        expect(await session.text()).not.toContain("Copied");
        expect(f.operation()).toBe(before);
        expect(f.parents(f.source[1])).toEqual(parents);
        await quitInlineRebaseTest(session);
      } finally {
        session.close();
      }
    });

  jjTest("pinned off-view ⧉ and ID text copy the found destination and keep it", async () => {
    const f = createInlineRebaseTestRepo();
    const session = await launchInlineRebaseTest(f, 80, true);
    const before = f.operation();
    const destination = f.destination[1].slice(0, 8);
    try {
      await beginInlineRebaseTest(session);
      session.writeRaw("F");
      await session.waitForText(/Find rebase destination/);
      session.writeRaw("inline-target");
      await session.press("enter");
      await session.waitForText(/Enter Choose/, { timeout: 20_000 });
      await session.press("enter");
      await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
      await clickInlineCopyTest(session, destination, "Destination (not in view):");
      await waitForInlineCopyTest(session, f.destination[1], 1);
      let text = await harness.waitForSnapshot(session, (frame) =>
        frame.includes(`Scope: Revisions · Copied ${destination}`),
      );
      expect(text).toContain("not in view");
      expect(text).toContain("Enter Rebase");
      // An inert key clears the words, so only the ID-text click can bring them back.
      session.writeRaw("s");
      text = await harness.waitForSnapshot(
        session,
        (frame) => frame.includes("Scope: Revisions") && !frame.includes("Copied"),
      );
      expect(text).toContain("not in view");
      // The pinned ID text copies the same exact ID.
      const lines = text.replace(/^\n/, "").split("\n");
      const y = lines.findIndex((line) => line.includes("Destination (not in view):"));
      await session.clickAt(lines[y]!.indexOf(destination), y);
      await waitForInlineCopyTest(session, f.destination[1], 2);
      text = await harness.waitForSnapshot(session, (frame) =>
        frame.includes(`Scope: Revisions · Copied ${destination}`),
      );
      expect(text).toContain("not in view");
      expect(text).toContain("Enter Rebase");
      expect(f.operation()).toBe(before);
      await session.press("escape");
      await quitInlineRebaseTest(session);
    } finally {
      session.close();
    }
  });

  jjTest(
    "emptied source with a pinned destination keeps pin, keep-or-drop and preview on a row ⧉",
    async () => {
      const f = createInlineRebaseTestRepo("timeline", { duplicateSource: true });
      const realJj = Bun.which("jj")!;
      const shimDir = join(f.cwd, "..", "rebase-copy-shim");
      mkdirSync(shimDir, { recursive: true });
      const previews = join(shimDir, "previews.jsonl");
      writeFileSync(previews, "");
      const shim = join(shimDir, "jj");
      writeFileSync(
        shim,
        `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("rebase")) appendFileSync(${JSON.stringify(previews)}, JSON.stringify(args) + "\\n");
const child = Bun.spawn([${JSON.stringify(realJj)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
`,
      );
      chmodSync(shim, 0o755);
      const before = f.operation();
      const workingCopy = f
        .jj(
          "--ignore-working-copy",
          "log",
          "--no-graph",
          "-r",
          "@",
          "-T",
          'commit_id ++ " " ++ change_id',
        )
        .split(/\s+/) as [string, string];
      const session = await harness.launchHunk({
        args: [
          "log",
          `change_id(${f.source[1]}) | change_id(${workingCopy[1]})`,
          "--vcs",
          "jj",
          "--color",
          "always",
          "--no-extensions",
        ],
        cwd: f.cwd,
        env: { ...f.env, PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}` },
        cols: 80,
        rows: 30,
      });
      try {
        await session.waitForText(/Inline working copy/, { timeout: 15_000 });
        await beginInlineRebaseTest(session);
        session.writeRaw("F");
        await session.waitForText(/Find rebase destination/);
        session.writeRaw("inline-target");
        await session.press("enter");
        await session.waitForText(/Enter Choose/, { timeout: 20_000 });
        await session.press("enter");
        await session.waitForText(/e Let it leave history/, { timeout: 20_000 });
        session.writeRaw("e");
        let text = await session.waitForText(/e Keep it in history/, { timeout: 20_000 });
        text = await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
        expect(text).toContain("not in view");
        const preview = text.split("\n").filter((line) => line.includes("will leave history"));
        expect(preview.length, text).toBeGreaterThan(0);
        const dryRuns = readFileSync(previews, "utf8");
        // The keep-or-drop preview ran, so an unchanged log can't be empty against empty.
        expect(dryRuns).toContain("--skip-emptied");
        await clickInlineCopyTest(session, workingCopy[1].slice(0, 8));
        await waitForInlineCopyTest(session, workingCopy[1], 1);
        text = await harness.waitForSnapshot(session, (frame) =>
          frame.includes(`Scope: Revisions · Copied ${workingCopy[1].slice(0, 8)}`),
        );
        expect(text).toContain("not in view");
        expect(text).toContain("e Keep it in history");
        expect(text).toContain("Enter Rebase");
        expect(text.split("\n").filter((line) => line.includes("will leave history"))).toEqual(
          preview,
        );
        // Give a re-preparation time to start; none may.
        await Bun.sleep(500);
        expect(readFileSync(previews, "utf8")).toBe(dryRuns);
        expect(await session.text()).toContain("e Keep it in history");
        expect(f.operation()).toBe(before);
        await session.press("escape");
        await quitInlineRebaseTest(session);
      } finally {
        session.close();
      }
    },
  );
});
