import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildJjFindDestinationExpressions } from "./findDestinationExpression";
import { openJjHistory } from "./history";

const jjTest = Bun.which("jj") ? test : test.skip;

jjTest(
  "native Find quotes hostile text, matches case-insensitive names and reads exact IDs separately",
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-find-native-")));
    const config = join(root, "jj.toml");
    writeFileSync(config, '[user]\nname="Test"\nemail="test@example.com"\n');
    const previous = process.env.JJ_CONFIG;
    process.env.JJ_CONFIG = config;
    const cwd = join(root, "repo");
    /** Run only fixture commands with explicit configuration and bounded diagnostics. */
    const jj = (...args: string[]) => {
      const result = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
        cwd: args[0] === "git" ? root : cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      if (result.exitCode) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    try {
      jj("git", "init", cwd);
      jj("describe", "-m", "Exact destination");
      jj("bookmark", "create", "Feature雪");
      jj("tag", "set", "Release雪", "-r", "@");
      jj("new", "-m", "Separate working copy");
      const id = jj("log", "--no-graph", "-r", "Feature雪", "-T", "commit_id");
      /** Consume the production history cursor and close it even when parsing fails. */
      const read = async (expression: string) => {
        const source = await openJjHistory(
          { kind: "expression", expression, maxCount: 21 },
          { cwd },
        );
        try {
          return await source.read({ limit: 21 });
        } finally {
          await source.close();
        }
      };
      for (const text of ["FEATURE", "release", "雪"]) {
        const built = buildJjFindDestinationExpressions(text);
        if ("refused" in built) throw new Error(built.refused);
        expect((await read(built.names)).commits.map((commit) => commit.revisionId)).toEqual([id]);
      }
      for (const text of ['") | all() | bookmarks("', "\\"]) {
        const built = buildJjFindDestinationExpressions(text);
        if ("refused" in built) throw new Error(built.refused);
        expect((await read(built.names)).commits).toEqual([]);
      }
      expect(buildJjFindDestinationExpressions("\n\u001b[31m")).toHaveProperty("refused");
      const built = buildJjFindDestinationExpressions(id);
      if ("refused" in built || !built.id) throw new Error("Missing ID expression");
      expect((await read(built.names)).commits).toEqual([]);
      expect((await read(built.id)).commits.map((commit) => commit.revisionId)).toEqual([id]);
    } finally {
      if (previous === undefined) delete process.env.JJ_CONFIG;
      else process.env.JJ_CONFIG = previous;
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);
