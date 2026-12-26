import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadJjReviewCommits, openJjHistory, parseJjHistory } from "./history";

const repos: string[] = [];
const jjTest = Bun.which("jj") ? test : test.skip;

/** Run native commands only inside a disposable divergence fixture. */
function runDivergenceTestJj(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [
      "jj",
      "--config",
      'user.name="Divergence Tester"',
      "--config",
      'user.email="divergence@example.invalid"',
      ...args,
    ],
    { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

afterEach(() => {
  for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
});

jjTest(
  "HK-43.2 preserves native divergence and qualified identities across graph styles, paging and filtering",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "hunk-divergent-history-"));
    repos.push(cwd);
    runDivergenceTestJj(cwd, "git", "init", "--no-colocate");
    const operation = runDivergenceTestJj(cwd, "op", "log", "--no-graph", "-n", "1", "-T", "id");
    runDivergenceTestJj(cwd, "describe", "-m", "Fork A");
    runDivergenceTestJj(cwd, "--at-op", operation, "describe", "-m", "Fork B");
    // Move `@` off both forks: the provider reports no emptiness for a working copy.
    runDivergenceTestJj(cwd, "new");
    const oracle = runDivergenceTestJj(
      cwd,
      "log",
      "--no-graph",
      "-r",
      "divergent()",
      "-T",
      'commit_id ++ " " ++ change_id ++ " " ++ change_id.short(8) ++ "/" ++ change_offset ++ "\\n"',
    )
      .split("\n")
      .map((line) => line.split(" "));
    expect(oracle).toHaveLength(2);
    const direct = await loadJjReviewCommits("divergent()", { cwd });
    expect(direct).toHaveLength(2);
    for (const graphStyle of ["default", "native"] as const) {
      for (const expression of ["all()", `commit_id(${oracle[0]![0]})`]) {
        const source = await openJjHistory({ kind: "expression", expression }, { cwd, graphStyle });
        const commits = [];
        try {
          for (;;) {
            const page = await source.read({ limit: 1 });
            commits.push(...page.commits);
            if (page.done) break;
          }
        } finally {
          await source.close();
        }
        const forks = commits.filter((commit) => commit.logicalId === oracle[0]![1]);
        expect(forks).toHaveLength(expression === "all()" ? 2 : 1);
        for (const commit of [...forks, ...direct]) {
          const native = oracle.find((entry) => entry[0] === commit.revisionId)!;
          expect(commit).toMatchObject({
            logicalId: native[1],
            displayId: native[2],
            isDivergent: true,
            isEmpty: true,
          });
        }
        for (const ordinary of commits.filter((commit) => commit.logicalId !== oracle[0]![1])) {
          expect(ordinary.isDivergent).toBe(false);
          expect(ordinary.displayId).not.toContain("/");
        }
      }
    }
  },
  30_000,
);

test("HK-43.2 refuses malformed or contradictory native divergence fields", () => {
  const fields = [
    "a".repeat(40),
    "kkkkkkkk/0",
    "k".repeat(32),
    "",
    "Ada",
    "",
    "2026-01-01T00:00:00Z",
    "Summary",
    "0",
    "",
    "",
    "",
    "",
    "false",
    "",
    "false",
    "true",
    "k",
    "false",
  ];
  // Nine unique letters mark the eight drawn, not the offset after them.
  const longPrefix = [...fields.slice(0, 17), "k".repeat(9), "false"];
  expect(parseJjHistory(longPrefix.join("\0"))[0]!.displayIdUniqueLength).toBe(8);
  expect(parseJjHistory(fields.join("\0"))[0]).toMatchObject({
    displayId: "kkkkkkkk/0",
    logicalId: "k".repeat(32),
    isDivergent: true,
  });
  for (const flag of ["", "1", "True", "null", "false"]) {
    const invalid = [...fields];
    invalid[16] = flag;
    expect(() => parseJjHistory(invalid.join("\0"))).toThrow("invalid history record");
  }
  for (const id of ["kkkkkkkk", "kkkkkkkk/", "kkkkkkkk/-1", "kkkkkkkk/1.5", "kkkkkkkk/1/2"]) {
    const invalid = [...fields];
    invalid[1] = id;
    expect(() => parseJjHistory(invalid.join("\0"))).toThrow("invalid history record");
  }
});
