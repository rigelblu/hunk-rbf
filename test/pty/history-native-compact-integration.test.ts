import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planHistoryPage } from "../../packages/hunk/src/core/history/lanePlanner";
import { projectResponsiveLogRow } from "../../packages/hunk/src/ui/log/responsiveLayout";
import type { LogPresentation } from "../../packages/hunk/src/ui/log/presentation";
import { openJjHistory } from "../../packages/hunk-jj/src/history";

const jjTest = Bun.which("jj") ? test : test.skip;
setDefaultTimeout(60_000);

const directories: string[] = [];
const initialJjConfig = process.env.JJ_CONFIG;
const initialConfigHome = process.env.XDG_CONFIG_HOME;
/** The revset the provider launches history with, used on both sides of the comparison. */
const LAUNCH_REVSET = "(ancestors(visible_heads()) ~ root())";
const GRAPH_STYLES = ["curved", "square", "ascii", "ascii-large"] as const;

afterEach(() => {
  if (initialJjConfig === undefined) delete process.env.JJ_CONFIG;
  else process.env.JJ_CONFIG = initialJjConfig;
  if (initialConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = initialConfigHome;
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * Builds a repository with a merge, an octopus merge, a fork and a straight run of revisions, plus
 * one jj config file per graph style. Every jj call uses an isolated config, never the developer's.
 */
function createCompactFixtureTest() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-compact-equiv-")));
  directories.push(root);
  const repo = join(root, "repo");
  const configs = Object.fromEntries(
    GRAPH_STYLES.map((style) => {
      const path = join(root, `jj-${style}.toml`);
      writeFileSync(
        path,
        `[user]\nname = "Compact Tester"\nemail = "compact@example.invalid"\n[ui]\npaginate = "never"\ngraph.style = "${style}"\n[signing]\nbehavior = "drop"\n`,
      );
      return [style, path];
    }),
  ) as Record<(typeof GRAPH_STYLES)[number], string>;
  const run = (style: (typeof GRAPH_STYLES)[number], cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd,
      env: {
        ...process.env,
        HOME: root,
        XDG_CONFIG_HOME: join(root, "xdg"),
        JJ_CONFIG: configs[style],
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  const jj = (...args: string[]) => run("curved", repo, ...args);
  run("curved", root, "git", "init", "--no-colocate", repo);
  const commit = (name: string, ...parents: string[]) => {
    jj("new", ...(parents.length ? parents : ["root()"]), "-m", name);
    writeFileSync(join(repo, `${name}.txt`), `${name}\n`);
    jj("bookmark", "set", name, "-r", "@");
  };
  commit("base");
  commit("left", "base");
  commit("right", "base");
  commit("merge", "left", "right");
  commit("side-a", "base");
  commit("side-b", "base");
  commit("side-c", "base");
  commit("octopus", "side-a", "side-b", "side-c");
  commit("fork-one", "octopus");
  commit("fork-two", "octopus");
  commit("join", "merge", "fork-one");
  commit("tip", "join", "fork-two");
  commit("straight-1", "tip");
  commit("straight-2", "straight-1");
  return { repo, configs, run };
}

/** A presentation for Graph view (jj style) at one spacing. */
function nativePresentation(compactRows: boolean): LogPresentation {
  return {
    graph: true,
    unicode: true,
    author: false,
    date: true,
    decorations: true,
    workspaceNames: true,
    compactRows,
  };
}

/** Strip trailing spaces so a prefix compares by its drawn cells. */
const trimmed = (text: string) => text.trimEnd();

/** Read the graph prefixes jj prints before each marker line, and any graph-only lines. */
function jjPrefixes(output: string, markers: readonly string[]) {
  return output
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const hit = markers.map((marker) => line.indexOf(marker)).filter((at) => at >= 0);
      return trimmed(hit.length ? line.slice(0, Math.min(...hit)) : line);
    });
}

describe("HK-110 compact rows match jj's own two-line graph", () => {
  for (const style of GRAPH_STYLES)
    jjTest(`in ${style}`, async () => {
      const fixture = createCompactFixtureTest();
      process.env.JJ_CONFIG = fixture.configs[style];
      process.env.XDG_CONFIG_HOME = join(fixture.repo, "..", "xdg");
      const source = await openJjHistory(
        { kind: "expression", expression: LAUNCH_REVSET },
        { cwd: fixture.repo },
      );
      const native = await source.openGraph!("native");
      const commits = [];
      for (;;) {
        const page = await native.read({ limit: 500 });
        commits.push(...page.commits);
        if (page.done) break;
      }
      expect(commits.length).toBeGreaterThanOrEqual(14);
      const rows = planHistoryPage(commits).rows;

      /** Every graph prefix of the projected rows, top to bottom, at one spacing. */
      const projectedPrefixes = (compactRows: boolean) => {
        const lines: string[] = [];
        for (const row of rows) {
          const projected = projectResponsiveLogRow({
            row,
            presentation: nativePresentation(compactRows),
            width: 120,
            now: Date.now(),
          });
          // The fixture's bookmarks are short, so no revision spills at 120 columns.
          expect(projected.metadataHeader!.spillSummary).toBe("");
          lines.push(trimmed(projected.graph), trimmed(projected.continuation));
          if (projected.textRowCount === 3) lines.push(trimmed(projected.convergence));
          lines.push(...projected.nativeAfter.map(trimmed));
        }
        return lines;
      };
      const jjLog = (template: string) =>
        fixture.run(style, fixture.repo, "log", "-r", LAUNCH_REVSET, "-T", template);

      const two = jjPrefixes(jjLog('"B1 " ++ change_id.short(8) ++ "\\n" ++ "B2\\n"'), [
        "B1",
        "B2",
      ]);
      expect(projectedPrefixes(true)).toEqual(two);
      // Control: comfortable spacing equals jj's three-line form.
      const three = jjPrefixes(
        jjLog('"B1 " ++ change_id.short(8) ++ "\\n" ++ "B2\\n" ++ "B3\\n"'),
        ["B1", "B2", "B3"],
      );
      expect(projectedPrefixes(false)).toEqual(three);
      // Compact drops rows, yet keeps the connectors: in this fixture they sit on line 2, and the
      // bottom `~` is the one third row that stays.
      expect(two.length).toBeLessThan(three.length);
      expect(two.some((line) => /[├┤┬┴┼+\\/]/u.test(line))).toBe(true);
    });
});
