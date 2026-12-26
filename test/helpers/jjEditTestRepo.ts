/** Build an isolated JJ repository whose rows cover every answer Change working copy can give. */
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The summaries of the rows, oldest first. The working copy on top is empty and has none. */
export const EDIT_TEST_ROWS = {
  parse: "feat: parse the config file",
  validate: "feat: validate config keys",
  report: "feat: report unknown keys",
  conflicted: "fix: tidy shared helper",
  agent: "wip: agent explores a cache",
} as const;

/**
 * Build `main` (immutable) <- parse <- validate <- report <- an empty `@`, with a conflicted fix on
 * validate and another workspace's working copy on parse.
 */
export function createJjEditTestRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-edit-")));
  const config = join(root, "jj.toml");
  writeFileSync(
    config,
    [
      "[user]",
      'name = "Edit Test"',
      'email = "edit@example.invalid"',
      "[signing]",
      'behavior = "drop"',
      "[ui]",
      'color = "never"',
      'paginate = "never"',
      "[revset-aliases]",
      "\"immutable_heads()\" = 'present(main)'",
      "",
    ].join("\n"),
  );
  const env = {
    ...process.env,
    JJ_CONFIG: config,
    XDG_CONFIG_HOME: join(root, "xdg"),
    HUNK_MCP_DISABLE: "1",
  };
  const run = (cwd: string, args: string[]) => {
    const child = Bun.spawnSync(["jj", ...args], { cwd, env });
    if (child.exitCode) throw new Error(child.stderr.toString());
    return child.stdout.toString();
  };
  const dir = join(root, "demo");
  const agentDir = join(root, "demo-agent");
  run(root, ["git", "init", dir]);
  const jj = (...args: string[]) => run(dir, args);
  /** Ask JJ without letting it record the files on disk. */
  const read = (...args: string[]) => jj("--ignore-working-copy", ...args);
  const write = (file: string, text: string) => writeFileSync(join(dir, file), text);
  const named = (subject: string) => `description(substring:"${subject}")`;
  write("readme.md", "base\n");
  jj("describe", "-m", "docs: start the readme");
  jj("new", "-m", EDIT_TEST_ROWS.parse);
  // On `@` itself this would make it immutable, and JJ would put an empty revision on top.
  jj("bookmark", "create", "main", "-r", "@-");
  write("config.ts", "parse\n");
  jj("new", "-m", EDIT_TEST_ROWS.validate);
  write("validate.ts", "validate\n");
  write("shared.ts", "v1\n");
  jj("new", "-m", EDIT_TEST_ROWS.report);
  write("report.ts", "report\n");
  jj("new", named(EDIT_TEST_ROWS.parse), "-m", EDIT_TEST_ROWS.conflicted);
  write("shared.ts", "v2\n");
  jj("rebase", "-r", "@", "-d", named(EDIT_TEST_ROWS.validate));
  jj("workspace", "add", "--name", "agent", "-r", named(EDIT_TEST_ROWS.parse), agentDir);
  writeFileSync(join(agentDir, "agent.ts"), "wip\n");
  run(agentDir, ["describe", "-m", EDIT_TEST_ROWS.agent]);
  jj("new", named(EDIT_TEST_ROWS.report));
  const template = (revset: string, text: string) =>
    read("log", "--no-graph", "-r", revset, "-T", text);
  return {
    root,
    dir,
    agentDir,
    env,
    jj,
    run,
    write,
    named,
    template,
    ref: (revset: string) => {
      const [revisionId, logicalId] = template(revset, 'commit_id ++ " " ++ change_id').split(" ");
      return { revisionId: revisionId!, logicalId: logicalId! };
    },
    /** Every file on disk with its content, without JJ's own folders. */
    files: () =>
      Object.fromEntries(
        readdirSync(dir)
          .filter((name) => !name.startsWith("."))
          .sort()
          .map((name) => [name, readFileSync(join(dir, name), "utf8")]),
      ),
    /** The files JJ says a revision holds. */
    tracked: (revset: string) => read("file", "list", "-r", revset).trim().split("\n").sort(),
    /** The descriptions of all operations, newest first. */
    operations: () =>
      read("op", "log", "--no-graph", "-T", 'description.first_line() ++ "\\n"').trim().split("\n"),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}
