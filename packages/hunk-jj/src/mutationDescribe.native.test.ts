import { afterEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readFileSync,
  unlinkSync,
  chmodSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toInternalVcsAdapter } from "../../hunk/src/extensions/runExtension";
import { openJjHistory } from "./history";
import { LogController } from "../../hunk/src/ui/log/controller";
import type { HistoryRuntime } from "../../hunk/src/ui/history/types";
import { persistedViewPreferencesFromOptions } from "../../hunk/src/core/run/config";
import { createTestExtensionSession } from "../../../test/helpers/extension-session";
import { createHistoryNativeAdmission } from "../../hunk/src/app/historyNativeAdmission";
import { createJjMutationCapability } from "./mutationRunner";
import {
  createHistoryMutationCoordinator,
  runCapturedMutationCommand,
} from "../../hunk/src/app/mutationCoordinator";

const nativeTest = Bun.which("jj") && process.platform === "darwin" ? test : test.skip;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Creates a three-revision native fixture isolated from personal configuration and repositories. */
function createTestDescribeRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-describe-native-")));
  roots.push(root);
  const config = join(root, "config.toml");
  writeFileSync(
    config,
    '[user]\nname="Test"\nemail="test@example.com"\n[signing]\nbehavior="drop"\n[revset-aliases]\n"immutable_heads()"="present(frozen)"\n',
  );
  const env = { ...process.env, JJ_CONFIG: config };
  const cwd = join(root, "repo");
  const run = (at: string, args: string[]) => {
    const result = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd: at,
      env,
      stdin: "ignore",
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
  writeFileSync(join(cwd, "two"), "two\n");
  jj("new", "-m", "third");
  writeFileSync(join(cwd, "three"), "three\n");
  jj("status");
  const ref = (rev: string) => {
    const parts = jj(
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
    return { revisionId: parts[0]!, logicalId: parts[1]! };
  };
  const operation = () =>
    jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id").trim();
  const capability = createJjMutationCapability({ env });
  const host = createHistoryMutationCoordinator({
    capability,
    cwd,
    runCaptured: (invocation, signal) => runCapturedMutationCommand(invocation, signal, { env }),
  });
  return { root, cwd, config, env, jj, ref, operation, capability, host };
}

nativeTest(
  "strict description read observes exact raw data without integrating a snapshot",
  async () => {
    const repo = createTestDescribeRepo();
    const source = repo.ref("@");
    const before = repo.operation();
    writeFileSync(join(repo.cwd, "three"), "pending not recorded\n");
    const result = await repo.host.descriptions!.read(source);
    expect(result.kind).toBe("read");
    if (result.kind !== "read") throw new Error(`read refused: ${result.kind}`);
    expect(result.observation.revision.description).toBe("third\n");
    expect(result.observation.revision.revisionId).toBe(source.revisionId);
    expect(result.completion).toMatchObject({
      commandStarted: true,
      settlement: { kind: "settled" },
    });
    expect(repo.operation()).toBe(before);
    await repo.host.descriptions!.dispose(result.observation.observationId);
  },
  60_000,
);

nativeTest(
  "a native observation cannot authorize another provider instance",
  async () => {
    const repo = createTestDescribeRepo();
    const read = await repo.host.descriptions!.read(repo.ref("@-"));
    expect(read.kind).toBe("read");
    if (read.kind !== "read") return;
    const other = createJjMutationCapability({ env: repo.env });
    const result = await other.prepare(
      {
        kind: "describe",
        source: read.observation.revision,
        originalObservationId: read.observation.observationId,
        description: "changed\n",
      },
      { cwd: repo.cwd },
    );
    expect(result).toMatchObject({ kind: "refused", code: "description-observation-invalid" });
  },
  60_000,
);

for (const target of ["@", "@--"]) {
  nativeTest(
    `captured Describe preserves confirmed content for ${target} with pending changes`,
    async () => {
      const repo = createTestDescribeRepo();
      const source = repo.ref(target);
      const read = await repo.host.descriptions!.read(source);
      if (read.kind !== "read") throw new Error(`unexpected read ${read.kind}`);
      const raw = read.observation.revision.description;
      const suffix = raw.includes("\n") ? raw.slice(raw.indexOf("\n")) : "";
      const description = "corrected café 😀" + suffix;
      writeFileSync(join(repo.cwd, "three"), "changed pending bytes\n");
      unlinkSync(join(repo.cwd, "two"));
      writeFileSync(join(repo.cwd, "added"), "added bytes\n");
      writeFileSync(join(repo.cwd, "line\nbreak"), "newline filename\n");
      chmodSync(join(repo.cwd, "one"), 0o755);
      symlinkSync("one", join(repo.cwd, "link"));
      const before = repo.operation();
      const prepared = await repo.host.prepare({
        kind: "describe",
        source,
        originalObservationId: read.observation.observationId,
        description,
      });
      if (prepared.kind !== "ready")
        throw new Error(
          `prepare ${prepared.kind}: ${prepared.kind === "refused" ? prepared.reason : "cancelled"}`,
        );
      expect(repo.operation()).toBe(before);
      expect(prepared.prepared.facts.files.kind).toBe("pending");
      const result = await repo.host.apply(
        prepared.prepared.handleId,
        new AbortController().signal,
      );
      expect(result.kind).toBe("ran");
      if (result.kind !== "ran") throw new Error(`apply ${result.reason}`);
      expect(result.verdict.outcome).toBe("completed");
      expect(result.description).toMatchObject({
        kind: "read",
        comparison: "exact",
        revision: { logicalId: source.logicalId },
      });
      if (result.description?.kind !== "read") return;
      expect(result.description.revision.description === description).toBe(true);
      expect(result.description.operationId).toBe(repo.operation());
      expect(result.process.stdin).toMatchObject({ write: "complete", close: "closed" });
      expect(readFileSync(join(repo.cwd, "three"), "utf8")).toBe("changed pending bytes\n");
      expect(
        repo.jj(
          "--ignore-working-copy",
          "file",
          "show",
          "-r",
          `change_id(${source.logicalId})`,
          "one",
        ),
      ).toBe("one\n");
      await repo.host.descriptions!.dispose(read.observation.observationId);
    },
    60_000,
  );
}

for (const [label, submitted, expected, verdict] of [
  ["exact no-op", "third\n", "third\n", "no-op"],
  ["empty clear", "", "", "completed"],
  ["native final LF", "literal café 😀", "literal café 😀\n", "completed"],
  [
    "literal controls and CRLF",
    "literal\u0000\u2028\ufffd\r\n\r\nbody\n",
    "literal\u0000\u2028\ufffd\r\n\r\nbody\n",
    "completed",
  ],
] as const) {
  nativeTest(
    `Describe judges ${label} from actual raw native readback`,
    async () => {
      const repo = createTestDescribeRepo();
      const source = repo.ref("@");
      const before = repo.operation();
      const read = await repo.host.descriptions!.read(source);
      if (read.kind !== "read") throw new Error(read.kind);
      const prepared = await repo.host.prepare({
        kind: "describe",
        source,
        originalObservationId: read.observation.observationId,
        description: submitted,
      });
      if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
      await repo.host.descriptions!.dispose(read.observation.observationId);
      const result = await repo.host.apply(
        prepared.prepared.handleId,
        new AbortController().signal,
      );
      expect(result.kind).toBe("ran");
      if (result.kind !== "ran") return;
      expect(result.verdict.outcome).toBe(verdict);
      expect(result.description).toMatchObject({
        kind: "read",
        revision: { description: expected },
        comparison: expected === submitted ? "exact" : "native-normalized",
      });
      if (verdict === "no-op") expect(repo.operation()).toBe(before);
    },
    60_000,
  );
}

nativeTest(
  "a body-only outside change makes the original raw observation stale without dispatch",
  async () => {
    const repo = createTestDescribeRepo();
    const source = repo.ref("@");
    const read = await repo.host.descriptions!.read(source);
    if (read.kind !== "read") throw new Error(read.kind);
    repo.jj("describe", "-m", "third\n\nnew external body");
    const before = repo.operation();
    const result = await repo.host.prepare({
      kind: "describe",
      source,
      originalObservationId: read.observation.observationId,
      description: "updated\n",
    });
    expect(result.kind).toBe("refused");
    expect(repo.operation()).toBe(before);
    expect(
      repo.jj("--ignore-working-copy", "log", "--no-graph", "-r", "@", "-T", "description"),
    ).toBe("third\n\nnew external body\n");
  },
  60_000,
);

nativeTest(
  "changed pending bytes require a refreshed confirmation and never inherit Apply",
  async () => {
    const repo = createTestDescribeRepo();
    const source = repo.ref("@");
    const read = await repo.host.descriptions!.read(source);
    if (read.kind !== "read") throw new Error(read.kind);
    writeFileSync(join(repo.cwd, "three"), "pending A\n");
    const prepared = await repo.host.prepare({
      kind: "describe",
      source,
      originalObservationId: read.observation.observationId,
      description: "updated\n",
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    writeFileSync(join(repo.cwd, "three"), "pending B\n");
    const before = repo.operation();
    const result = await repo.host.apply(prepared.prepared.handleId, new AbortController().signal);
    expect(result).toMatchObject({
      kind: "not-run",
      reason: "changed",
      refreshed: { kind: "ready" },
    });
    expect(repo.operation()).toBe(before);
    expect(readFileSync(join(repo.cwd, "three"), "utf8")).toBe("pending B\n");
    if (
      result.kind !== "not-run" ||
      result.reason !== "changed" ||
      result.refreshed.kind !== "ready"
    )
      return;
    const actual = await repo.host.apply(
      result.refreshed.prepared.handleId,
      new AbortController().signal,
    );
    expect(actual).toMatchObject({ kind: "ran", verdict: { outcome: "completed" } });
  },
  60_000,
);

nativeTest(
  "matching stored text cannot hide an unrelated operation after native Describe",
  async () => {
    const repo = createTestDescribeRepo();
    const source = repo.ref("@");
    const host = createHistoryMutationCoordinator({
      capability: repo.capability,
      cwd: repo.cwd,
      runCaptured: async (invocation, signal) => {
        const process = await runCapturedMutationCommand(invocation, signal, { env: repo.env });
        repo.jj("describe", "-r", "@--", "-m", "outside writer");
        return process;
      },
    });
    const read = await host.descriptions!.read(source);
    if (read.kind !== "read") throw new Error(read.kind);
    const prepared = await host.prepare({
      kind: "describe",
      source,
      originalObservationId: read.observation.observationId,
      description: "updated\n",
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    const result = await host.apply(prepared.prepared.handleId, new AbortController().signal);
    expect(result).toMatchObject({
      kind: "ran",
      verdict: { outcome: "unexpected" },
      description: { kind: "read", comparison: "exact" },
    });
  },
  60_000,
);

for (const target of ["@", "@--"]) {
  nativeTest(
    `real Hunk refresh follows the edited logical revision ${target} without redispatch`,
    async () => {
      const repo = createTestDescribeRepo();
      const wrapper = join(repo.root, "jj-fixture");
      writeFileSync(
        wrapper,
        `#!${process.execPath}\nconst child = Bun.spawn([${JSON.stringify(Bun.which("jj"))}, ...Bun.argv.slice(2)], {env: {...process.env, JJ_CONFIG: ${JSON.stringify(repo.config)}}, stdin: "inherit", stdout: "inherit", stderr: "inherit"}); process.exit(await child.exited);\n`,
      );
      chmodSync(wrapper, 0o755);
      let dispatches = 0;
      const host = createHistoryMutationCoordinator({
        capability: repo.capability,
        cwd: repo.cwd,
        runCaptured: (invocation, signal) => {
          dispatches++;
          return runCapturedMutationCommand(invocation, signal, { env: repo.env });
        },
      });
      const admission = createHistoryNativeAdmission(() => host.hasUnsettledReads());
      const adapter = toInternalVcsAdapter({
        id: "native-refresh-fixture",
        name: "JJ fixture",
        detect: () => null,
        history: {
          open: (input, context) =>
            openJjHistory(input, {
              cwd: context.cwd,
              jjExecutable: wrapper,
              signal: context.signal,
            }),
          planReview: (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
        },
      });
      const open = async (signal?: AbortSignal) =>
        admission.guardSource(
          await adapter.history!.open({ all: true }, { cwd: repo.cwd, signal }),
        );
      let source = await open();
      const runtime: HistoryRuntime = {
        input: {
          kind: "history",
          color: "never",
          format: "compact",
          ascii: false,
          static: false,
          extensionsEnabled: false,
          extensionPaths: [],
        },
        source,
        extensionSession: createTestExtensionSession(),
        providerId: "jj",
        providerName: "Jujutsu",
        repoRoot: repo.cwd,
        notices: [],
        customThemes: [],
        keybindings: {},
        initialViewPreferences: persistedViewPreferencesFromOptions({}),
        promptSaveViewPreferences: false,
        mutations: host,
        planReview: async (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
        reopenSource: open,
        acceptSource: async (replacement) => {
          const previous = source;
          source = replacement;
          runtime.source = replacement;
          await previous.close();
        },
        close: async () => {
          await host.close();
          await source.close();
        },
      };
      const controller = new LogController(runtime);
      try {
        await controller.loadMore({ throwOnError: true });
        const selected = repo.ref(target);
        expect(controller.highlightLoadedRevision(selected.revisionId)).toBe(true);
        const read = await host.descriptions!.read(selected);
        if (read.kind !== "read") throw new Error(read.kind);
        writeFileSync(join(repo.cwd, "three"), "preserved pending refresh bytes\n");
        unlinkSync(join(repo.cwd, "two"));
        writeFileSync(join(repo.cwd, "new-refresh-file"), "added\n");
        const prepared = await host.prepare({
          kind: "describe",
          source: selected,
          originalObservationId: read.observation.observationId,
          description: "refreshed summary\n\nbody\n",
        });
        if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
        const result = await host.apply(prepared.prepared.handleId, new AbortController().signal);
        expect(result).toMatchObject({ kind: "ran", verdict: { outcome: "completed" } });
        await host.descriptions!.dispose(read.observation.observationId);
        expect(await controller.refreshAfterMutation()).toBe(true);
        const snapshot = controller.getSnapshot();
        expect(snapshot.rows[snapshot.selected]?.commit).toMatchObject({
          logicalId: selected.logicalId,
          subject: "refreshed summary",
        });
        expect(snapshot.rows[snapshot.selected]?.commit.revisionId).not.toBe(selected.revisionId);
        expect(readFileSync(join(repo.cwd, "three"), "utf8")).toBe(
          "preserved pending refresh bytes\n",
        );
        expect(dispatches).toBe(1);
        await controller.refresh();
        expect(dispatches).toBe(1);
      } finally {
        await controller.close();
      }
    },
    60_000,
  );
}

/** Wraps real JJ output to inject transport failures without replacing repository behavior. */
function createTestDescribeWire(
  repo: ReturnType<typeof createTestDescribeRepo>,
  mode: string,
  activeFile?: string,
) {
  const wrapper = join(repo.root, `wire-${mode}`);
  writeFileSync(
    wrapper,
    `#!${process.execPath}
const args = Bun.argv.slice(2);
const child = Bun.spawn([${JSON.stringify(Bun.which("jj"))}, ...args], {env: {...process.env, JJ_CONFIG: ${JSON.stringify(repo.config)}}, stdin: "inherit", stdout: "pipe", stderr: "pipe"});
let [output, error, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).arrayBuffer(), child.exited]);
const template = args[args.indexOf("-T") + 1] ?? "";
const active = ${activeFile ? `await Bun.file(${JSON.stringify(activeFile)}).exists()` : "true"};
const mode = ${JSON.stringify(mode)};
if (active && (mode === "bytes" || mode === "surrogate") && code === 0 && args.includes("log") && !args.includes("op") && template.includes("description.escape_json()")) {
  const entries = new TextDecoder().decode(output).trimEnd().split("\\n").map(JSON.parse);
  for (const entry of entries) entry.d = mode === "surrogate" ? String.fromCharCode(0xd800) : "WIRE_INVALID_SENTINEL";
  const text = entries.map(JSON.stringify).join("\\n") + "\\n";
  output = mode === "surrogate" ? Buffer.from(text) : Buffer.concat(text.split("WIRE_INVALID_SENTINEL").flatMap((part, index) => index ? [Buffer.from([0xc3, 0x28]), Buffer.from(part)] : [Buffer.from(part)]));
}
if (active && mode === "scope" && code === 0 && args.includes("log") && args.some((arg) => arg.includes("descendants(commit_id(")) && template.includes("description.escape_json()")) {
  const lines = new TextDecoder().decode(output).trimEnd().split("\\n");
  output = Buffer.from(lines.filter((_line, index) => index !== 1).join("\\n") + "\\n");
}
if (active && mode === "privacy-status" && args.includes("status")) { error = Buffer.from("private-description-payload"); code = 1; }
if (active && code === 0 && args.includes("file") && args.includes("list") && template.includes("file_type")) {
  const text = new TextDecoder().decode(output); const lines = text.trimEnd().split("\\n");
  if (mode === "truncated") output = Buffer.from(text.slice(0, -1));
  if (mode === "missing") output = Buffer.from(lines.slice(1).join("\\n") + "\\n");
  if (mode === "duplicate") output = Buffer.from(text + lines[0] + "\\n");
}
await Promise.all([Bun.write(Bun.stdout, output), Bun.write(Bun.stderr, error)]); process.exit(code);
`,
  );
  chmodSync(wrapper, 0o755);
  return createHistoryMutationCoordinator({
    capability: createJjMutationCapability({ env: repo.env, jjExecutable: wrapper }),
    cwd: repo.cwd,
    runCaptured: (invocation, signal) =>
      runCapturedMutationCommand(invocation, signal, { env: repo.env }),
  });
}

for (const mode of ["bytes", "surrogate", "truncated", "missing", "duplicate", "scope"]) {
  nativeTest(
    `strict native description read refuses ${mode} evidence without writable repair`,
    async () => {
      const repo = createTestDescribeRepo();
      const source = repo.ref(mode === "scope" ? "@--" : "@");
      const before = repo.operation();
      const host = createTestDescribeWire(repo, mode);
      const result = await host.descriptions!.read(source);
      expect(result.kind).not.toBe("read");
      expect(result.completion).toMatchObject({
        commandStarted: true,
        settlement: { kind: "settled" },
      });
      if (mode === "bytes" || mode === "surrogate")
        expect(result).toMatchObject({ kind: "failed", code: "invalid-encoding" });
      else expect(result).toMatchObject({ kind: "unsupported" });
      expect(repo.operation()).toBe(before);
      await host.close();
    },
    60_000,
  );
}

nativeTest(
  "unread actual native content never becomes success from matching exit and empty effects",
  async () => {
    const repo = createTestDescribeRepo();
    const source = repo.ref("@");
    const active = join(repo.root, "corrupt-now");
    const host = createTestDescribeWire(repo, "bytes", active);
    const read = await host.descriptions!.read(source);
    if (read.kind !== "read") throw new Error(read.kind);
    const prepared = await host.prepare({
      kind: "describe",
      source,
      originalObservationId: read.observation.observationId,
      description: "updated\n",
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    // The actual command starts once; its output turns on corruption only for subsequent native reads.
    const wrapperText = readFileSync(join(repo.root, "wire-bytes"), "utf8").replace(
      "await Promise.all([Bun.write(Bun.stdout, output)",
      `if (args.includes("describe") && !args.includes("--no-integrate-operation")) await Bun.write(${JSON.stringify(active)}, "active");\nawait Promise.all([Bun.write(Bun.stdout, output)`,
    );
    writeFileSync(join(repo.root, "wire-bytes"), wrapperText);
    chmodSync(join(repo.root, "wire-bytes"), 0o755);
    const result = await host.apply(prepared.prepared.handleId, new AbortController().signal);
    expect(result).toMatchObject({
      kind: "ran",
      process: { exitCode: 0 },
      verdict: { outcome: "unexpected" },
      description: { kind: "unread" },
    });
  },
  60_000,
);

nativeTest(
  "read and preview suppress signing while actual Describe preserves configured signing",
  async () => {
    const repo = createTestDescribeRepo();
    const source = repo.ref("@");
    writeFileSync(
      repo.config,
      '[user]\nname="Test"\nemail="test@example.com"\n[signing]\nbehavior="force"\nbackend="ssh"\nkey="/nonexistent/private-test-signing-key"\n[revset-aliases]\n"immutable_heads()"="present(frozen)"\n',
    );
    const before = repo.operation();
    const read = await repo.host.descriptions!.read(source);
    expect(read.kind).toBe("read");
    if (read.kind !== "read") return;
    const prepared = await repo.host.prepare({
      kind: "describe",
      source,
      originalObservationId: read.observation.observationId,
      description: "private submitted text\n",
    });
    expect(prepared.kind).toBe("ready");
    if (prepared.kind !== "ready") return;
    expect(repo.operation()).toBe(before);
    const result = await repo.host.apply(prepared.prepared.handleId, new AbortController().signal);
    expect(result.kind).toBe("ran");
    if (result.kind !== "ran") return;
    expect(result.process.exitCode).not.toBe(0);
    expect(["completed", "no-op"]).not.toContain(result.verdict.outcome);
    expect(result.description).toMatchObject({
      kind: "read",
      revision: { description: "third\n" },
    });
    expect(result.process.text).not.toContain("private-test-signing-key");
    expect(result.process.text).not.toContain("private submitted text");
  },
  60_000,
);

nativeTest(
  "final-check refusal suppresses native diagnostics through the refreshed preparation",
  async () => {
    const repo = createTestDescribeRepo();
    const source = repo.ref("@");
    const active = join(repo.root, "status-fails-now");
    const host = createTestDescribeWire(repo, "privacy-status", active);
    const read = await host.descriptions!.read(source);
    if (read.kind !== "read") throw new Error(read.kind);
    const prepared = await host.prepare({
      kind: "describe",
      source,
      originalObservationId: read.observation.observationId,
      description: "updated\n",
    });
    if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
    writeFileSync(active, "active");
    const before = repo.operation();
    const result = await host.apply(prepared.prepared.handleId, new AbortController().signal);
    expect(result).toMatchObject({
      kind: "not-run",
      reason: "changed",
      refreshed: { kind: "refused" },
    });
    if (result.kind === "not-run" && result.reason === "changed")
      expect(result.refreshed).not.toHaveProperty("providerText");
    expect(repo.operation()).toBe(before);
  },
  60_000,
);

nativeTest(
  "a missing source directory returns positively not-started and can close",
  async () => {
    const repo = createTestDescribeRepo();
    const host = createHistoryMutationCoordinator({
      capability: repo.capability,
      cwd: join(repo.root, "missing-directory"),
    });
    expect(await host.descriptions!.read(repo.ref("@"))).toMatchObject({
      kind: "failed",
      completion: {
        commandStarted: false,
        settlement: { kind: "settled", proof: { kind: "not-started" } },
      },
    });
    expect(host.hasUnsettledReads()).toBe(false);
    await host.close();
  },
  60_000,
);

for (const target of ["@", "@--"]) {
  for (const pending of [false, true]) {
    nativeTest(
      `combined Describe and recovery preserve exact body and files for ${target}, pending=${pending}`,
      async () => {
        const repo = createTestDescribeRepo();
        const source = repo.ref(target);
        const raw = () =>
          repo.jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            `change_id(${source.logicalId})`,
            "-T",
            "description",
          );
        const original = raw();
        const read = await repo.host.descriptions!.read(source);
        if (read.kind !== "read") throw new Error(read.kind);
        const suffix = original.slice(original.indexOf("\n"));
        const submitted = "corrected summary" + suffix;
        if (pending) writeFileSync(join(repo.cwd, "three"), "pending work to preserve\n");
        const prepared = await repo.host.prepare({
          kind: "describe",
          source,
          originalObservationId: read.observation.observationId,
          description: submitted,
        });
        if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
        await repo.host.descriptions!.dispose(read.observation.observationId);
        const saved = await repo.host.apply(
          prepared.prepared.handleId,
          new AbortController().signal,
        );
        expect(saved).toMatchObject({
          kind: "ran",
          verdict: { outcome: "completed" },
          description: { kind: "read", revision: { description: submitted } },
        });
        expect(raw()).toBe(submitted);
        // Describe may record the confirmed snapshot. New edits after Save must still refuse recovery.
        if (pending) {
          expect(readFileSync(join(repo.cwd, "three"), "utf8")).toBe("pending work to preserve\n");
          writeFileSync(join(repo.cwd, "three"), "later unrecorded work\n");
        }
        const afterSave = repo.operation();
        const undo = await repo.host.prepare({ kind: "undo" });
        if (pending) {
          expect(undo).toMatchObject({ kind: "refused" });
          expect(undo.kind === "refused" && undo.reason).toContain("unrecorded changes");
          expect(repo.operation()).toBe(afterSave);
          expect(readFileSync(join(repo.cwd, "three"), "utf8")).toBe("later unrecorded work\n");
          expect(raw()).toBe(submitted);
        } else {
          if (undo.kind !== "ready") throw new Error(JSON.stringify(undo));
          expect(
            await repo.host.apply(undo.prepared.handleId, new AbortController().signal),
          ).toMatchObject({ kind: "ran", verdict: { outcome: "completed" } });
          expect(raw()).toBe(original);
          const redo = await repo.host.prepare({ kind: "redo" });
          if (redo.kind !== "ready") throw new Error(JSON.stringify(redo));
          expect(
            await repo.host.apply(redo.prepared.handleId, new AbortController().signal),
          ).toMatchObject({ kind: "ran", verdict: { outcome: "completed" } });
          expect(raw()).toBe(submitted);
          expect(readFileSync(join(repo.cwd, "three"), "utf8")).toBe("three\n");
        }
        await repo.host.close();
      },
      90_000,
    );
  }
}

nativeTest(
  "stale original reads provide only a unique pinned current hint and never adopt or write",
  async () => {
    const repo = createTestDescribeRepo();
    const original = repo.ref("@");
    repo.jj("describe", "-m", "outside summary\n\nnew external body");
    const actual = repo.ref("@");
    const head = repo.operation();
    const stale = await repo.host.descriptions!.read(original);
    expect(stale).toMatchObject({
      kind: "stale",
      current: actual,
      completion: { settlement: { kind: "settled" } },
    });
    expect(repo.operation()).toBe(head);
    if (stale.kind !== "stale" || !stale.current) throw new Error("Missing unique current hint");
    const read = await repo.host.descriptions!.read(stale.current);
    expect(read).toMatchObject({
      kind: "read",
      observation: { revision: { description: "outside summary\n\nnew external body\n" } },
    });
    expect(repo.operation()).toBe(head);
    if (read.kind === "read") await repo.host.descriptions!.dispose(read.observation.observationId);
    await repo.host.close();
  },
  60_000,
);
