/** Exercise the real provider and host with JJ-resolved editors in isolated native repositories. */
import { afterEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readFileSync,
  openSync,
  closeSync,
  constants,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJjMutationCapability } from "./mutationRunner";
import { createHistoryMutationCoordinator } from "../../hunk/src/app/mutationCoordinator";

const nativeTest = Bun.which("jj") && process.platform === "darwin" ? test : test.skip;
const roots: string[] = [];
let originalConfig = process.env.JJ_CONFIG;
let originalEditor = process.env.JJ_EDITOR;
afterEach(() => {
  if (originalConfig === undefined) delete process.env.JJ_CONFIG;
  else process.env.JJ_CONFIG = originalConfig;
  if (originalEditor === undefined) delete process.env.JJ_EDITOR;
  else process.env.JJ_EDITOR = originalEditor;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Keep writer and strict reader on the same actual host environment, with only local fixture config. */
function createTestEditorRepo(text: string | null, fail = false) {
  originalConfig = process.env.JJ_CONFIG;
  originalEditor = process.env.JJ_EDITOR;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-description-editor-")));
  roots.push(root);
  const config = join(root, "config.toml");
  const editor = join(root, "editor.ts");
  writeFileSync(
    editor,
    `${text === null ? "" : `await Bun.write(process.argv.at(-1)!, ${JSON.stringify(text)});`}\nprocess.exit(${fail ? 1 : 0});\n`,
  );
  writeFileSync(
    config,
    `[user]\nname="Test"\nemail="test@example.com"\n[signing]\nbehavior="drop"\n[ui]\neditor=${JSON.stringify([process.execPath, editor])}\n`,
  );
  process.env.JJ_CONFIG = config;
  delete process.env.JJ_EDITOR;
  const cwd = join(root, "repo");
  const run = (at: string, args: string[]) => {
    const result = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd: at,
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  run(root, ["git", "init", cwd]);
  const jj = (...args: string[]) => run(cwd, args);
  writeFileSync(join(cwd, "one"), "one\n");
  jj("describe", "-m", "first\n\nbody");
  jj("new", "-m", "second");
  jj("new", "-m", "third");
  const ref = (rev: string) => {
    const [revisionId, logicalId] = jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      rev,
      "-T",
      'commit_id ++ " " ++ change_id',
    )
      .trim()
      .split(" ");
    return { revisionId: revisionId!, logicalId: logicalId! };
  };
  let runs = 0;
  // Runs the real JJ until a test makes `status`, the read of unrecorded files, fail.
  const wrapper = join(root, "jj-wrapper.sh");
  const broken = join(root, "status-broken");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nif [ -e ${JSON.stringify(broken)} ]; then case " $* " in *" status "*) exit 1;; esac; fi\nexec jj "$@"\n`,
    { mode: 0o755 },
  );
  const breakStatus = () => writeFileSync(broken, "");
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  const host = createHistoryMutationCoordinator({
    capability: createJjMutationCapability({ jjExecutable: wrapper }),
    cwd,
  });
  const handoff: NonNullable<Parameters<typeof host.apply>[2]> = async (
    invocation,
    _signal,
    context,
  ) => {
    runs++;
    expect(invocation.terminal).toBe("handed-over");
    expect(invocation.stdin).toBeUndefined();
    const result = Bun.spawnSync([invocation.executable, ...invocation.args], {
      cwd: invocation.cwd,
      env: context?.nativeEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      started: true,
      exitCode: result.exitCode,
      signal: null,
      wasInterrupted: false,
      terminal: "handed-over",
      terminalRestored: true,
      text: result.stderr.toString(),
    };
  };
  return {
    root,
    cwd,
    config,
    editor,
    jj,
    git,
    breakStatus,
    ref,
    host,
    handoff,
    runs: () => runs,
  };
}

for (const target of ["@", "@--"])
  for (const dirty of [false, true])
    for (const save of [false, true]) {
      nativeTest(
        `editor ${save ? "save" : "no-op"} at ${target}, pending=${dirty}`,
        async () => {
          const repo = createTestEditorRepo(save ? "new café 😀\n\ncomplete body\n" : null);
          const source = repo.ref(target);
          const read = await repo.host.descriptions!.read(source);
          if (read.kind !== "read") throw new Error(`read ${read.kind}`);
          if (dirty) writeFileSync(join(repo.cwd, "pending"), "pending content\n");
          const prepared = await repo.host.prepare({
            kind: "describe-editor",
            source,
            originalObservationId: read.observation.observationId,
          });
          if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
          expect(repo.runs()).toBe(0);
          const result = await repo.host.apply(
            prepared.prepared.handleId,
            new AbortController().signal,
            repo.handoff,
          );
          if (result.kind !== "ran") throw new Error(JSON.stringify(result));
          expect(result.description).toMatchObject({ kind: "read", comparison: "editor-authored" });
          expect(result.verdict.headline).toBe(
            save
              ? "Description saved."
              : dirty
                ? "Description unchanged. JJ recorded pending file changes."
                : "Description unchanged.",
          );
          expect(result.verdict.outcome).toBe(save || dirty ? "completed" : "no-op");
          expect(repo.runs()).toBe(1);
          await repo.host.close();
        },
        60_000,
      );
    }

nativeTest(
  "ancestor editor rewrite preserves merged descendants, ordered parents and local bookmarks",
  async () => {
    const repo = createTestEditorRepo("edited ancestor café\n\nfull body\n");
    const source = repo.ref("@--");
    const second = repo.ref("@-");
    const left = repo.ref("@");
    repo.jj("bookmark", "create", "described-target", "-r", source.revisionId);
    repo.jj("bookmark", "create", "left-tip", "-r", left.revisionId);
    repo.jj("new", source.revisionId, "-m", "right descendant");
    writeFileSync(join(repo.cwd, "right"), "right branch bytes\n");
    repo.jj("describe", "-m", "right descendant");
    const right = repo.ref("@");
    repo.jj("bookmark", "create", "right-tip", "-r", right.revisionId);
    repo.jj("new", left.revisionId, right.revisionId, "-m", "merge descendant");
    const merge = repo.ref("@");
    repo.jj("bookmark", "create", "merge-tip", "-r", merge.revisionId);
    const descendants = [source, second, left, right, merge];
    const before = descendants.map((ref) => ({
      ...ref,
      description: repo.jj(
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        ref.logicalId,
        "-T",
        "description",
      ),
      parents: repo.jj(
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        ref.logicalId,
        "-T",
        'parents.map(|p| p.change_id()).join(" ")',
      ),
    }));
    const bookmarks = [
      ["described-target", source.logicalId],
      ["left-tip", left.logicalId],
      ["right-tip", right.logicalId],
      ["merge-tip", merge.logicalId],
    ] as const;
    const read = await repo.host.descriptions!.read(source);
    if (read.kind !== "read") throw new Error(read.kind);
    const prepared = await repo.host.prepare({
      kind: "describe-editor",
      source,
      originalObservationId: read.observation.observationId,
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    expect(repo.runs()).toBe(0);
    const result = await repo.host.apply(
      prepared.prepared.handleId,
      new AbortController().signal,
      repo.handoff,
    );
    expect(result).toMatchObject({
      kind: "ran",
      verdict: { outcome: "completed", headline: "Description saved." },
    });
    expect(repo.runs()).toBe(1);
    for (const old of before) {
      const current = repo.ref(old.logicalId);
      expect(current.revisionId).not.toBe(old.revisionId);
      expect(
        repo.jj(
          "--ignore-working-copy",
          "diff",
          "--from",
          old.revisionId,
          "--to",
          current.revisionId,
          "--git",
        ),
      ).toBe("");
      expect(
        repo.jj(
          "--ignore-working-copy",
          "log",
          "--no-graph",
          "-r",
          old.logicalId,
          "-T",
          'parents.map(|p| p.change_id()).join(" ")',
        ),
      ).toBe(old.parents);
      expect(
        repo.jj(
          "--ignore-working-copy",
          "log",
          "--no-graph",
          "-r",
          old.logicalId,
          "-T",
          "description",
        ),
      ).toBe(
        old.logicalId === source.logicalId
          ? "edited ancestor café\n\nfull body\n"
          : old.description,
      );
    }
    for (const [bookmark, logicalId] of bookmarks)
      expect(repo.ref(bookmark).logicalId).toBe(logicalId);
    expect(
      repo
        .jj(
          "--ignore-working-copy",
          "log",
          "--no-graph",
          "-r",
          `descendants(${source.logicalId})`,
          "-T",
          'change_id ++ "\\n"',
        )
        .trim()
        .split("\n")
        .sort(),
    ).toEqual(descendants.map((ref) => ref.logicalId).sort());
    expect(
      repo.jj(
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        merge.logicalId,
        "-T",
        'parents.map(|p| p.change_id()).join(" ")',
      ),
    ).toBe(`${left.logicalId} ${right.logicalId}`);
    await repo.host.close();
  },
  60_000,
);

nativeTest(
  "editor environment override is refused before a writer starts",
  async () => {
    const repo = createTestEditorRepo("changed\n");
    const read = await repo.host.descriptions!.read(repo.ref("@"));
    if (read.kind !== "read") throw new Error(read.kind);
    process.env.JJ_EDITOR = "changed-after-observation";
    const result = await repo.host.prepare({
      kind: "describe-editor",
      source: read.observation.revision,
      originalObservationId: read.observation.observationId,
    });
    expect(result).toMatchObject({ kind: "refused", code: "description-stale" });
    expect(repo.runs()).toBe(0);
    await repo.host.close();
  },
  60_000,
);

for (const dirty of [false, true])
  nativeTest(
    `native editor failure distinguishes recorded snapshot, pending=${dirty}`,
    async () => {
      const repo = createTestEditorRepo("discarded buffer\n", true);
      const read = await repo.host.descriptions!.read(repo.ref("@"));
      if (read.kind !== "read") throw new Error(read.kind);
      if (dirty) writeFileSync(join(repo.cwd, "pending"), "pending\n");
      const prepared = await repo.host.prepare({
        kind: "describe-editor",
        source: read.observation.revision,
        originalObservationId: read.observation.observationId,
      });
      if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
      const result = await repo.host.apply(
        prepared.prepared.handleId,
        new AbortController().signal,
        repo.handoff,
      );
      expect(result).toMatchObject({
        kind: "ran",
        verdict: {
          outcome: "failed",
          headline: dirty
            ? "Editor failed. JJ recorded pending file changes."
            : "Editor failed. Description unchanged.",
        },
        description: {
          kind: "read",
          comparison: "editor-authored",
          revision: { description: "third\n" },
        },
      });
      await repo.host.close();
    },
    60_000,
  );

for (const interrupted of [false, true])
  nativeTest(
    `JJ stopping before it records pending files leaves the description unchanged, interrupted=${interrupted}`,
    async () => {
      const repo = createTestEditorRepo("never opened\n");
      const read = await repo.host.descriptions!.read(repo.ref("@"));
      if (read.kind !== "read") throw new Error(read.kind);
      writeFileSync(join(repo.cwd, "pending"), "pending\n");
      const prepared = await repo.host.prepare({
        kind: "describe-editor",
        source: read.observation.revision,
        originalObservationId: read.observation.observationId,
      });
      if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
      const result = await repo.host.apply(
        prepared.prepared.handleId,
        new AbortController().signal,
        async () => ({
          started: true,
          exitCode: interrupted ? null : 1,
          signal: interrupted ? "SIGINT" : null,
          wasInterrupted: interrupted,
          terminal: "handed-over",
          terminalRestored: true,
          text: "",
        }),
      );
      expect(result).toMatchObject({
        kind: "ran",
        change: { kind: "read", value: { operations: [] } },
        verdict: {
          outcome: "failed",
          headline: `${interrupted ? "Edit interrupted." : "Editor failed."} Description unchanged.`,
        },
      });
      await repo.host.close();
    },
    60_000,
  );

const CHANGED_MORE = "Edit changed more than the description.";
type EditorTestRepo = ReturnType<typeof createTestEditorRepo>;
for (const { name, isPending, isInterrupted, during, headline } of [
  {
    name: "an editor that overwrites a tracked file and then fails",
    during: undefined,
    headline: CHANGED_MORE,
  },
  {
    name: "an interrupted edit during which a tracked file changed",
    isInterrupted: true,
    during: (repo: EditorTestRepo) => writeFileSync(join(repo.cwd, "one"), "overwritten\n"),
    headline: CHANGED_MORE,
  },
  {
    name: "an unrecorded file saved again before JJ recorded it",
    isPending: true,
    during: (repo: EditorTestRepo) => writeFileSync(join(repo.cwd, "pending"), "again\n"),
    headline: CHANGED_MORE,
  },
  {
    name: "a Git branch made meanwhile",
    during: (repo: EditorTestRepo) =>
      repo.git("branch", "made-meanwhile", repo.ref("@-").revisionId),
    headline: CHANGED_MORE,
  },
  {
    name: "files that can't be read afterwards",
    during: (repo: EditorTestRepo) => repo.breakStatus(),
    headline: "Edit result unknown.",
  },
  {
    name: "files that can't be read afterwards, some unrecorded",
    isPending: true,
    during: (repo: EditorTestRepo) => repo.breakStatus(),
    headline: "Edit result unknown.",
  },
])
  nativeTest(
    `a failed edit never claims more than was checked: ${name}`,
    async () => {
      const repo = createTestEditorRepo(null, true);
      if (!during)
        writeFileSync(
          repo.editor,
          `await Bun.write(${JSON.stringify(join(repo.cwd, "one"))}, "overwritten\\n");\nprocess.exit(1);\n`,
        );
      const read = await repo.host.descriptions!.read(repo.ref("@"));
      if (read.kind !== "read") throw new Error(read.kind);
      if (isPending) writeFileSync(join(repo.cwd, "pending"), "pending\n");
      const prepared = await repo.host.prepare({
        kind: "describe-editor",
        source: read.observation.revision,
        originalObservationId: read.observation.observationId,
      });
      if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
      const result = await repo.host.apply(
        prepared.prepared.handleId,
        new AbortController().signal,
        during
          ? async () => {
              during(repo);
              return {
                started: true,
                exitCode: isInterrupted ? null : 1,
                signal: isInterrupted ? "SIGINT" : null,
                wasInterrupted: isInterrupted ?? false,
                terminal: "handed-over",
                terminalRestored: true,
                text: "",
              };
            }
          : repo.handoff,
      );
      if (!during) expect(readFileSync(join(repo.cwd, "one"), "utf8")).toBe("overwritten\n");
      expect(result).toMatchObject({
        kind: "ran",
        change: { kind: "read", value: { operations: [] } },
        verdict: { outcome: "unexpected", headline },
      });
      await repo.host.close();
    },
    60_000,
  );

nativeTest(
  "native empty full-description edit is a saved empty value",
  async () => {
    const repo = createTestEditorRepo("");
    const read = await repo.host.descriptions!.read(repo.ref("@--"));
    if (read.kind !== "read") throw new Error(read.kind);
    const prepared = await repo.host.prepare({
      kind: "describe-editor",
      source: read.observation.revision,
      originalObservationId: read.observation.observationId,
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    const result = await repo.host.apply(
      prepared.prepared.handleId,
      new AbortController().signal,
      repo.handoff,
    );
    expect(result).toMatchObject({
      kind: "ran",
      verdict: { outcome: "completed", headline: "Description saved." },
      description: { kind: "read", revision: { description: "" } },
    });
    await repo.host.close();
  },
  60_000,
);

nativeTest(
  "a file saved during editor ownership cannot receive clean saved wording",
  async () => {
    const repo = createTestEditorRepo("changed\n");
    writeFileSync(
      repo.editor,
      `await Bun.write(${JSON.stringify(join(repo.cwd, "late"))}, "late pending file"); await Bun.write(process.argv.at(-1)!, "changed\\n");`,
    );
    const read = await repo.host.descriptions!.read(repo.ref("@"));
    if (read.kind !== "read") throw new Error(read.kind);
    const prepared = await repo.host.prepare({
      kind: "describe-editor",
      source: read.observation.revision,
      originalObservationId: read.observation.observationId,
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    const result = await repo.host.apply(
      prepared.prepared.handleId,
      new AbortController().signal,
      repo.handoff,
    );
    expect(result).toMatchObject({ kind: "ran", verdict: { outcome: "unexpected" } });
    await repo.host.close();
  },
  60_000,
);

nativeTest(
  "environment change after prepare stops before execution",
  async () => {
    const repo = createTestEditorRepo("changed\n");
    const read = await repo.host.descriptions!.read(repo.ref("@"));
    if (read.kind !== "read") throw new Error(read.kind);
    const prepared = await repo.host.prepare({
      kind: "describe-editor",
      source: read.observation.revision,
      originalObservationId: read.observation.observationId,
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    process.env.JJ_EDITOR = "changed-after-prepare";
    const result = await repo.host.apply(
      prepared.prepared.handleId,
      new AbortController().signal,
      repo.handoff,
    );
    expect(result).toMatchObject({ kind: "not-run", reason: "changed" });
    expect(repo.runs()).toBe(0);
    await repo.host.close();
  },
  60_000,
);

for (const behavior of ["own", "force"] as const)
  for (const verifiable of [false, true])
    for (const dirty of [false, true])
      nativeTest(
        `SSH ${behavior}, verifiable=${verifiable}, pending=${dirty} admits only provable signing`,
        async () => {
          const repo = createTestEditorRepo("signed editor message\n");
          const key = join(repo.root, "fixture-signing-key");
          const generated = Bun.spawnSync(
            ["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key],
            { stdout: "pipe", stderr: "pipe" },
          );
          expect(generated.exitCode).toBe(0);
          const allowed = join(repo.root, "allowed-signers");
          writeFileSync(allowed, `test@example.com ${readFileSync(`${key}.pub`, "utf8")}`);
          writeFileSync(
            repo.config,
            readFileSync(repo.config, "utf8").replace(
              'behavior="drop"',
              `behavior="${behavior}"\nbackend="ssh"\nkey=${JSON.stringify(key)}${verifiable ? `\nbackends.ssh.allowed-signers=${JSON.stringify(allowed)}` : ""}`,
            ),
          );
          const read = await repo.host.descriptions!.read(repo.ref("@--"));
          if (read.kind !== "read") throw new Error(read.kind);
          if (dirty) writeFileSync(join(repo.cwd, "pending"), "pending content\n");
          const prepared = await repo.host.prepare({
            kind: "describe-editor",
            source: read.observation.revision,
            originalObservationId: read.observation.observationId,
          });
          if (!verifiable) {
            expect(prepared).toMatchObject({
              kind: "refused",
              code: "description-profile-unsupported",
            });
            expect(repo.runs()).toBe(0);
          } else {
            if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
            const result = await repo.host.apply(
              prepared.prepared.handleId,
              new AbortController().signal,
              repo.handoff,
            );
            expect(result).toMatchObject({
              kind: "ran",
              verdict: { outcome: "completed", headline: "Description saved." },
            });
            expect(
              repo.jj(
                "--ignore-working-copy",
                "log",
                "--no-graph",
                "-r",
                `change_id(${read.observation.revision.logicalId})`,
                "-T",
                "signature.status()",
              ),
            ).toBe("good");
          }
          await repo.host.close();
        },
        60_000,
      );

nativeTest(
  "foreign history authored while the editor owns the terminal cannot be reported as saved",
  async () => {
    const repo = createTestEditorRepo("changed\n");
    writeFileSync(
      repo.editor,
      `const other = Bun.spawnSync(["jj", "describe", "-r", "@", "-m", "foreign"], { cwd: ${JSON.stringify(repo.cwd)}, stdout: "pipe", stderr: "pipe" }); if(other.exitCode !== 0) process.exit(9); await Bun.write(process.argv.at(-1)!, "changed\\n");`,
    );
    const read = await repo.host.descriptions!.read(repo.ref("@--"));
    if (read.kind !== "read") throw new Error(read.kind);
    const prepared = await repo.host.prepare({
      kind: "describe-editor",
      source: read.observation.revision,
      originalObservationId: read.observation.observationId,
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    const result = await repo.host.apply(
      prepared.prepared.handleId,
      new AbortController().signal,
      repo.handoff,
    );
    expect(result).toMatchObject({ kind: "ran", verdict: { outcome: "unexpected" } });
    expect(repo.runs()).toBe(1);
    await repo.host.close();
  },
  60_000,
);

nativeTest(
  "reparenting the owned operation away from the captured baseline cannot prove a saved result",
  async () => {
    const repo = createTestEditorRepo("changed\n");
    const read = await repo.host.descriptions!.read(repo.ref("@--"));
    if (read.kind !== "read") throw new Error(read.kind);
    const prepared = await repo.host.prepare({
      kind: "describe-editor",
      source: read.observation.revision,
      originalObservationId: read.observation.observationId,
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    const result = await repo.host.apply(
      prepared.prepared.handleId,
      new AbortController().signal,
      async (...args) => {
        const outcome = await repo.handoff(...args);
        repo.jj("op", "abandon", `..${read.observation.operationId}`);
        return outcome;
      },
    );
    expect(result).toMatchObject({
      kind: "ran",
      verdict: { outcome: "unexpected", headline: "Edit result unknown." },
    });
    expect(repo.runs()).toBe(1);
    await repo.host.close();
  },
  60_000,
);

nativeTest(
  "a verifier FIFO refuses without blocking the original preparation or close",
  async () => {
    const repo = createTestEditorRepo("changed\n");
    const key = join(repo.root, "fixture-key");
    expect(
      Bun.spawnSync(["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key]).exitCode,
    ).toBe(0);
    const fifo = join(repo.root, "verifier-pipe");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    writeFileSync(
      repo.config,
      readFileSync(repo.config, "utf8").replace(
        'behavior="drop"',
        `behavior="force"\nbackend="ssh"\nkey=${JSON.stringify(key)}\nbackends.ssh.allowed-signers=${JSON.stringify(fifo)}`,
      ),
    );
    const read = await repo.host.descriptions!.read(repo.ref("@"));
    if (read.kind !== "read") throw new Error(read.kind);
    const pending = repo.host.prepare({
      kind: "describe-editor",
      source: read.observation.revision,
      originalObservationId: read.observation.observationId,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      pending,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 10_000);
      }),
    ]);
    clearTimeout(timer);
    if (result === null) {
      // Unblock the original buggy reader before failing, so this regression never strands the fixture.
      try {
        const writer = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
        closeSync(writer);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENXIO") throw error;
      }
      await pending;
    }
    expect(result).toMatchObject({ kind: "refused", code: "description-profile-unsupported" });
    expect(repo.runs()).toBe(0);
    await repo.host.close();
  },
  60_000,
);

nativeTest(
  "description-dependent immutability cannot be hidden by editor-authored text masking",
  async () => {
    const repo = createTestEditorRepo("locked\n");
    writeFileSync(
      repo.config,
      `${readFileSync(repo.config, "utf8")}\n[revset-aliases]\n"immutable_heads()"='subject("locked")'\n`,
    );
    const read = await repo.host.descriptions!.read(repo.ref("@--"));
    if (read.kind !== "read") throw new Error(read.kind);
    expect(read.observation.revision.isImmutable).toBe(false);
    const prepared = await repo.host.prepare({
      kind: "describe-editor",
      source: read.observation.revision,
      originalObservationId: read.observation.observationId,
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    const result = await repo.host.apply(
      prepared.prepared.handleId,
      new AbortController().signal,
      repo.handoff,
    );
    expect(result).toMatchObject({
      kind: "ran",
      verdict: { outcome: "unexpected", headline: "Edit changed more than the description." },
      description: { kind: "read", revision: { isImmutable: true } },
    });
    await repo.host.close();
  },
  60_000,
);

nativeTest(
  "caller environment mutation after strict read entry cannot alter the retained observation or writer",
  async () => {
    const repo = createTestEditorRepo("frozen environment\n");
    const override = { ...process.env };
    const host = createHistoryMutationCoordinator({
      capability: createJjMutationCapability({ env: override }),
      cwd: repo.cwd,
    });
    const pending = host.descriptions!.read(repo.ref("@"));
    override.JJ_CONFIG = join(repo.root, "nonexistent-options-mutation");
    const read = await pending;
    if (read.kind !== "read") throw new Error(read.kind);
    expect(read.observation.revision.description).toBe("third\n");
    const prepared = await host.prepare({
      kind: "describe-editor",
      source: read.observation.revision,
      originalObservationId: read.observation.observationId,
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    const result = await host.apply(
      prepared.prepared.handleId,
      new AbortController().signal,
      repo.handoff,
    );
    expect(result).toMatchObject({
      kind: "ran",
      verdict: { outcome: "completed", headline: "Description saved." },
    });
    await host.close();
    await repo.host.close();
  },
  60_000,
);

nativeTest(
  "readback retains the child's frozen environment when the host environment changes during handoff",
  async () => {
    const repo = createTestEditorRepo("frozen writer\n");
    const read = await repo.host.descriptions!.read(repo.ref("@"));
    if (read.kind !== "read") throw new Error(read.kind);
    const prepared = await repo.host.prepare({
      kind: "describe-editor",
      source: read.observation.revision,
      originalObservationId: read.observation.observationId,
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    const result = await repo.host.apply(
      prepared.prepared.handleId,
      new AbortController().signal,
      async (...args) => {
        const outcome = await repo.handoff(...args);
        process.env.JJ_EDITOR = "private-new-host-editor-value";
        return outcome;
      },
    );
    expect(result).toMatchObject({
      kind: "ran",
      verdict: { outcome: "completed", headline: "Description saved." },
    });
    expect(JSON.stringify(result)).not.toContain("private-new-host-editor-value");
    await repo.host.close();
  },
  60_000,
);

nativeTest(
  "a differing explicit read environment cannot choose the editor writer environment",
  async () => {
    const repo = createTestEditorRepo("should never write\n");
    const host = createHistoryMutationCoordinator({
      capability: createJjMutationCapability({
        env: { ...process.env, HUNK_TEST_PRIVATE_READER: "private-reader-only" },
      }),
      cwd: repo.cwd,
    });
    const read = await host.descriptions!.read(repo.ref("@"));
    if (read.kind !== "read") throw new Error(read.kind);
    const prepared = await host.prepare({
      kind: "describe-editor",
      source: read.observation.revision,
      originalObservationId: read.observation.observationId,
    });
    expect(prepared).toMatchObject({ kind: "refused", code: "description-stale" });
    expect(repo.runs()).toBe(0);
    expect(JSON.stringify(prepared)).not.toContain("private-reader-only");
    await host.close();
    await repo.host.close();
  },
  60_000,
);

nativeTest(
  "multiple visible target versions retain distinct attention without replay",
  async () => {
    const repo = createTestEditorRepo("editor version\n");
    const read = await repo.host.descriptions!.read(repo.ref("@--"));
    if (read.kind !== "read") throw new Error(read.kind);
    const prepared = await repo.host.prepare({
      kind: "describe-editor",
      source: read.observation.revision,
      originalObservationId: read.observation.observationId,
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    const result = await repo.host.apply(
      prepared.prepared.handleId,
      new AbortController().signal,
      async (...args) => {
        const outcome = await repo.handoff(...args);
        repo.jj(
          "--at-op",
          read.observation.operationId,
          "describe",
          "-r",
          `commit_id(${read.observation.revision.revisionId})`,
          "-m",
          "another version",
        );
        repo.jj("status");
        return outcome;
      },
    );
    expect(result).toMatchObject({
      kind: "ran",
      verdict: { outcome: "unexpected", headline: "Edit created another version." },
    });
    expect(repo.runs()).toBe(1);
    await repo.host.close();
  },
  60_000,
);

nativeTest(
  "first native description after Create accepts JJ author timestamp initialization",
  async () => {
    const repo = createTestEditorRepo("first authored text\n");
    repo.jj("new");
    const source = repo.ref("@");
    const read = await repo.host.descriptions!.read(source);
    if (read.kind !== "read") throw new Error(JSON.stringify(read));
    const prepared = await repo.host.prepare({
      kind: "describe-editor",
      source,
      originalObservationId: read.observation.observationId,
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    await Bun.sleep(1100);
    const result = await repo.host.apply(
      prepared.prepared.handleId,
      new AbortController().signal,
      repo.handoff,
    );
    if (result.kind !== "ran") throw new Error(JSON.stringify(result));
    expect(result.verdict.headline).toBe("Description saved.");
    expect(result.verdict.outcome).toBe("completed");
    await repo.host.close();
  },
  30_000,
);

nativeTest(
  "a save is verified under the empty revision jj new leaves, whose author time JJ resets",
  async () => {
    const repo = createTestEditorRepo("edited below the working copy\n");
    repo.jj("new");
    const source = repo.ref("@-");
    const read = await repo.host.descriptions!.read(source);
    if (read.kind !== "read") throw new Error(JSON.stringify(read));
    const prepared = await repo.host.prepare({
      kind: "describe-editor",
      source,
      originalObservationId: read.observation.observationId,
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    await Bun.sleep(1100);
    const result = await repo.host.apply(
      prepared.prepared.handleId,
      new AbortController().signal,
      repo.handoff,
    );
    if (result.kind !== "ran") throw new Error(JSON.stringify(result));
    expect(result.verdict.headline).toBe("Description saved.");
    expect(result.verdict.outcome).toBe("completed");
    await repo.host.close();
  },
  30_000,
);

nativeTest(
  "first native description after Create preserves pending file snapshot author time",
  async () => {
    const repo = createTestEditorRepo("first authored text\n");
    repo.jj("new");
    writeFileSync(repo.editor, "await Bun.sleep(1100);\n" + readFileSync(repo.editor, "utf8"));
    const source = repo.ref("@");
    const read = await repo.host.descriptions!.read(source);
    if (read.kind !== "read") throw new Error(JSON.stringify(read));
    writeFileSync(join(repo.cwd, "pending-after-create"), "pending content\n");
    const prepared = await repo.host.prepare({
      kind: "describe-editor",
      source,
      originalObservationId: read.observation.observationId,
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    await Bun.sleep(1100);
    const result = await repo.host.apply(
      prepared.prepared.handleId,
      new AbortController().signal,
      repo.handoff,
    );
    if (result.kind !== "ran") throw new Error(JSON.stringify(result));
    expect(repo.jj("file", "show", "pending-after-create")).toBe("pending content\n");
    expect(result.verdict.outcome).toBe("completed");
    await repo.host.close();
  },
  30_000,
);
