/** Create isolated native JJ recovery fixtures without reading developer configuration. */
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionVcsMutationExecution } from "hunkdiff/extension";

/** Supply native commands, head/file reads and captured one-shot execution for recovery tests. */
export function createJjRecoveryTestRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-jj-recovery-")));
  const config = join(root, "config.toml");
  writeFileSync(
    config,
    '[user]\nname="Recovery Test"\nemail="recovery@example.test"\n[signing]\nbehavior="drop"\n',
  );
  const env = { ...process.env, JJ_CONFIG: config, JJ_CONFIG_NO_DEFAULT: "1" };
  const dir = join(root, "repo");
  const run = (args: string[], cwd = dir) => {
    const p = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return p.stdout.toString().trim();
  };
  run(["git", "init", dir], root);
  writeFileSync(join(dir, "note.txt"), "recorded\n");
  run(["describe", "-m", "first"]);
  run(["describe", "-m", "second"]);
  run(["describe", "-m", "third"]);
  const calls: string[][] = [];
  const execution: ExtensionVcsMutationExecution = {
    signal: new AbortController().signal,
    async run(invocation) {
      calls.push(invocation.args);
      const p = Bun.spawnSync([invocation.executable, ...invocation.args], {
        cwd: invocation.cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
      });
      return {
        started: true,
        exitCode: p.exitCode,
        signal: null,
        wasInterrupted: false,
        terminal: invocation.terminal,
        terminalRestored: true,
        text: `${p.stderr}\n${p.stdout}`.trim(),
      };
    },
  };
  return {
    root,
    dir,
    env,
    run,
    calls,
    execution,
    operation: () =>
      run(["--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"]),
    description: () =>
      run([
        "--ignore-working-copy",
        "log",
        "-r",
        "@",
        "--no-graph",
        "-T",
        "description.first_line()",
      ]),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}
