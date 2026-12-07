/**
 * Stages a `jj` wrapper that fails the first history read after a real Abandon returns, so a
 * post-run refresh fails while the action itself runs and verifies.
 *
 * The wrapper logs every call's arguments and passes them to the real `jj`. The action runner's
 * calls all carry `--config ui.quiet=false`, so the read-back verifies; the first later `log`
 * without it (the refresh's history read) exits 1 with `Error: controlled history read failure`.
 * Every call after that passes through.
 *
 * Run directly to stage a disposable repository for a person to open:
 * `bun test/helpers/historyReadFailureJj.ts <empty-dir>`
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

/** Options that take the next argument as their value, so it is never read as the subcommand. */
const VALUE_OPTIONS = new Set([
  "--at-op",
  "--at-operation",
  "--color",
  "--config",
  "--config-file",
  "--repository",
  "-R",
]);

/** Write the wrapper as `<binDir>/jj` and return where it logs and how to put it on `PATH`. */
export function writeHistoryReadFailureJjTest(binDir: string, realJj: string) {
  mkdirSync(binDir, { recursive: true });
  const log = join(binDir, "calls.jsonl");
  const abandoned = join(binDir, "abandon-returned");
  const failed = join(binDir, "history-read-failed");
  const script = join(binDir, "jj");
  writeFileSync(
    script,
    `#!${process.execPath}
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const valueOptions = new Set(${JSON.stringify([...VALUE_OPTIONS])});
let subcommand;
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (valueOptions.has(arg)) index++;
  else if (!arg.startsWith("-")) {
    subcommand = arg;
    break;
  }
}
const fromRunner = args.includes("ui.quiet=false");
if (
  subcommand === "log" &&
  !fromRunner &&
  existsSync(${JSON.stringify(abandoned)}) &&
  !existsSync(${JSON.stringify(failed)})
) {
  writeFileSync(${JSON.stringify(failed)}, "failed");
  process.stderr.write("Error: controlled history read failure\\n");
  process.exit(1);
}
const child = Bun.spawn([${JSON.stringify(realJj)}, ...args], {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
const code = await child.exited;
if (subcommand === "abandon" && !args.includes("--no-integrate-operation"))
  writeFileSync(${JSON.stringify(abandoned)}, "returned");
process.exit(code);
`,
  );
  chmodSync(script, 0o755);
  return {
    log,
    path: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
    /** Return each logged call's arguments. */
    calls: () =>
      readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]),
  };
}

/** Create a repository with two commits under `root`, configured apart from the user's JJ config. */
export function createHistoryReadFailureRepoTest(root: string) {
  const config = join(root, "jj.toml");
  writeFileSync(
    config,
    '[user]\nname = "Recovery Tester"\nemail = "recovery@example.com"\n[signing]\nbehavior = "drop"\n',
  );
  const env = { JJ_CONFIG: config, JJ_EDITOR: undefined, EDITOR: undefined, VISUAL: undefined };
  const cwd = join(root, "repo");
  const run = (dir: string, args: string[]) => {
    const result = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd: dir,
      env: { ...process.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  run(root, ["git", "init", cwd]);
  writeFileSync(join(cwd, "first.txt"), "first\n");
  run(cwd, ["commit", "-m", "R1 older"]);
  writeFileSync(join(cwd, "second.txt"), "second\n");
  run(cwd, ["commit", "-m", "R2 newer"]);
  return { cwd, config, env, jj: (...args: string[]) => run(cwd, args) };
}

if (import.meta.main) {
  const root = process.argv[2];
  if (!root) throw new Error("Usage: bun test/helpers/historyReadFailureJj.ts <empty-dir>");
  mkdirSync(root, { recursive: true });
  const realJj = Bun.which("jj");
  if (!realJj) throw new Error("jj is not on PATH.");
  const repo = createHistoryReadFailureRepoTest(root);
  const wrapper = writeHistoryReadFailureJjTest(join(root, "bin"), realJj);
  const configHome = join(root, "config-home");
  mkdirSync(configHome, { recursive: true });
  process.stdout.write(
    [
      `Staged ${repo.cwd}. Open it with the hunk build under test, automatic refresh off:`,
      `cd ${repo.cwd} && env PATH="${join(root, "bin")}${delimiter}$PATH" JJ_CONFIG='${repo.config}' XDG_CONFIG_HOME='${configHome}' <hunk> log --vcs jj`,
      `Highlight "R1 older", press a, then Enter. The wrapper logs calls to ${wrapper.log}.`,
      "",
    ].join("\n"),
  );
}
