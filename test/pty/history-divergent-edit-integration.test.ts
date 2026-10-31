/** Exercises exact divergent selection and Retry through the compiled terminal and native provider. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestDivergentDescriptionVersions } from "../helpers/jj-divergent-description";
import { createJjRecoveryTestRepo } from "../helpers/jjRecoveryTestRepo";
import { createPtyHarness } from "./harness";

const harness = createPtyHarness();
const repos: ReturnType<typeof createJjRecoveryTestRepo>[] = [];
const nativeTest = Bun.which("jj") && process.platform === "darwin" ? test : test.skip;
setDefaultTimeout(90_000);
afterEach(async () => {
  await harness.cleanup();
  for (const repo of repos.splice(0)) repo.dispose();
});

// ─────────────────────────────────────────────────────────────────────────────
// Helpers

/** Opens identical native versions with B as working copy and a controllable real configured editor. */
async function openDivergentEditTest(cols: number, filtered = false, workingCopyTarget = false) {
  const repo = createJjRecoveryTestRepo();
  repos.push(repo);
  const jj = (...args: string[]) => {
    const result = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd: repo.dir,
      env: repo.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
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
  const originalVersions = createTestDivergentDescriptionVersions({ cwd: repo.dir, jj, ref });
  const versions = workingCopyTarget
    ? { ...originalVersions, chosen: originalVersions.peer, peer: originalVersions.chosen }
    : originalVersions;
  const workingCopyBefore = ref("@");
  const peerBefore = versions.metadata(versions.peer);
  const initial = join(repo.root, "editor-original");
  const launches = join(repo.root, "editor-launches");
  const editor = join(repo.root, "editor.ts");
  writeFileSync(
    editor,
    `import {appendFileSync} from "node:fs";
const file=process.argv.at(-1)!;
appendFileSync(${JSON.stringify(launches)}, "start\\n");
await Bun.write(${JSON.stringify(initial)}, await Bun.file(file).text());
process.stdin.setRawMode(true);
process.stdout.write("\\nDIVERGENT_EDITOR_READY\\n");
process.stdin.on("data", async bytes => {
if(bytes.toString().includes("s")){await Bun.write(file,"Editor selected\\n\\ncomplete editor body\\n");process.exit(0);}
if(bytes.toString().includes("f"))process.exit(7);
});process.stdin.resume();`,
  );
  appendFileSync(
    join(repo.root, "config.toml"),
    `\n[ui]\neditor=${JSON.stringify([process.execPath, editor])}\n`,
  );
  const display = (id: string) =>
    jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      `commit_id(${id})`,
      "-T",
      'change_id.short(8) ++ "/" ++ change_offset',
    ).trim();
  const chosenDisplay = display(versions.chosen.revisionId);
  const peerDisplay = display(versions.peer.revisionId);
  const session = await harness.launchHunk({
    args: [
      "log",
      "--vcs",
      "jj",
      "--no-extensions",
      "--color",
      "never",
      ...(filtered ? [`commit_id(${versions.chosen.revisionId})`] : ["--all"]),
    ],
    cwd: repo.dir,
    env: repo.env,
    cols,
    rows: cols === 60 ? 16 : 24,
  });
  await session.waitForText(chosenDisplay, { timeout: 20_000 });
  if (!filtered) {
    await session.waitForText(peerDisplay, { timeout: 20_000 });
    await session.press("home");
    if (workingCopyTarget) await session.press("down");
    await session.press("m");
    await harness.waitForSnapshot(
      session,
      (text) =>
        text.split("\n").some((line) => line.includes(peerDisplay) && line.includes("Selected")),
      20_000,
    );
    await session.press(workingCopyTarget ? "home" : "down");
  }
  return {
    repo,
    jj,
    ref,
    versions,
    peerBefore,
    workingCopyBefore,
    display,
    session,
    initial,
    launches,
    chosenDisplay,
    peerDisplay,
  };
}

/** Proves only the highlighted physical target changed and the marked peer stayed exact. */
function assertDivergentEditTestResult(
  state: Awaited<ReturnType<typeof openDivergentEditTest>>,
  description: string,
) {
  const { repo, jj, ref, versions, peerBefore, workingCopyBefore } = state;
  expect(versions.metadata(versions.peer)).toBe(peerBefore);
  const ids = jj(
    "--ignore-working-copy",
    "log",
    "--no-graph",
    "-r",
    `change_id(${versions.chosen.logicalId})`,
    "-T",
    'commit_id ++ "\\n"',
  )
    .trim()
    .split("\n");
  expect(ids).toHaveLength(2);
  const selected = ref(`commit_id(${ids.find((id) => id !== versions.peer.revisionId)!})`);
  expect(selected.revisionId).not.toBe(versions.chosen.revisionId);
  expect(ref("@")).toEqual(
    workingCopyBefore.revisionId === versions.chosen.revisionId ? selected : workingCopyBefore,
  );
  expect(JSON.parse(versions.metadata(selected)).description).toBe(description);
  expect(versions.tree(selected)).toBe(versions.tree(versions.chosen));
  expect(repo.operation()).not.toBe("");
}

/** Wait for current normal history after native editor ownership ends. */
async function waitDivergentEditorReturnTest(
  session: Awaited<ReturnType<typeof openDivergentEditTest>>["session"],
) {
  await session.waitForText(/m (?:Select|Unselect)/, { timeout: 20_000 });
  await session.waitIdle();
  const frame = await session.text();
  expect(frame).not.toContain("DIVERGENT_EDITOR_READY");
  expect(frame).not.toContain("Description saved.");
  expect(frame).not.toContain("History refreshed.");
}

// ─────────────────────────────────────────────────────────────────────────────
// Terminal behavior

for (const workingCopyTarget of [false, true])
  for (const cols of [60, 120])
    nativeTest(
      `divergent e edits highlighted ${workingCopyTarget ? "working-copy" : "non-working-copy"} version and preserves the marked peer at ${cols}`,
      async () => {
        const state = await openDivergentEditTest(cols, false, workingCopyTarget);
        const { session, versions } = state;
        await session.press("e");
        await session.waitForText("Enter Save", { timeout: 20_000 });
        await session.press(["ctrl", "u"]);
        await session.type("Inline selected");
        const frame = await harness.waitForSnapshot(
          session,
          (text) =>
            text
              .split("\n")
              .some(
                (line) =>
                  line.includes(state.chosenDisplay) &&
                  !line.includes("Selected") &&
                  line.includes("(divergent)") &&
                  line.includes(cols === 60 ? "selected" : "Inline selected"),
              ) && text.includes("Enter Save"),
          20_000,
        );
        expect(frame).not.toContain("Ready to save");
        expect(frame).not.toContain("Description body kept");
        expect(frame).not.toContain("Mainline unavailable");
        expect(frame).toContain("(divergent)");
        expect(frame.split("\n").find((line) => line.includes(state.peerDisplay))).toContain(
          "Selected",
        );
        expect(frame.split("\n").find((line) => line.includes(state.chosenDisplay))).not.toContain(
          "Selected",
        );
        await session.press("enter");
        await session.waitForText("Summary saved.", { timeout: 20_000 });
        assertDivergentEditTestResult(
          state,
          "Inline selected" + versions.raw.slice(versions.raw.indexOf("\n")),
        );
        await session.press("q");
      },
    );

for (const workingCopyTarget of [false, true])
  for (const cols of [80, 120])
    nativeTest(
      `divergent E hands the highlighted ${workingCopyTarget ? "working-copy" : "non-working-copy"} version to the editor and preserves the marked peer at ${cols}`,
      async () => {
        const state = await openDivergentEditTest(cols, false, workingCopyTarget);
        const { session, initial, launches, versions } = state;
        await session.press(["shift", "e"]);
        await session.waitForText("DIVERGENT_EDITOR_READY", { timeout: 20_000 });
        expect(readFileSync(initial, "utf8").startsWith(versions.raw)).toBe(true);
        await session.press("s");
        await waitDivergentEditorReturnTest(session);
        assertDivergentEditTestResult(state, "Editor selected\n\ncomplete editor body\n");
        expect(readFileSync(launches, "utf8")).toBe("start\n");
        await session.press("e");
        const next = await harness.waitForSnapshot(
          session,
          (text) => text.includes("Enter Save") || text.includes("could not be resolved"),
          20_000,
        );
        expect(next).not.toContain("could not be resolved");
        expect(next).toContain("Editor selected");
        expect(next).toContain("Enter Save");
        await session.press("escape");
        await session.press("q");
      },
    );

nativeTest(
  "filtered divergent Retry refuses hidden A and never edits its surviving peer",
  async () => {
    const state = await openDivergentEditTest(80, true);
    const { session, repo, jj, versions, peerBefore } = state;
    await session.press("e");
    await session.waitForText("Enter Save", { timeout: 20_000 });
    await session.type(" retained");
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("retained") && text.includes("Enter Save"),
      20_000,
    );
    jj(
      "describe",
      "-r",
      `commit_id(${versions.chosen.revisionId})`,
      "-m",
      "external selected\n\nexternal body\n",
    );
    const externalHead = repo.operation();
    await session.press("enter");
    await session.waitForText("Revision changed.", { timeout: 20_000 });
    await session.press("f3");
    const frame = await harness.waitForSnapshot(
      session,
      (text) =>
        text.includes("retained") &&
        text.includes("The selected description changed after history was loaded."),
      20_000,
    );
    expect(frame).not.toContain("Enter Save");
    expect(repo.operation()).toBe(externalHead);
    expect(versions.metadata(versions.peer)).toBe(peerBefore);
    await session.press("escape");
    await session.waitForText("Keep editing");
    await session.click(/d Discard/);
    await session.press("q");
  },
);

nativeTest(
  "divergent Retry keeps visible physical A after a third version renumbers its display offset",
  async () => {
    const state = await openDivergentEditTest(80, true);
    const { session, repo, jj, ref, versions, chosenDisplay, peerBefore } = state;
    await session.press("e");
    await session.waitForText("Enter Save", { timeout: 20_000 });
    await session.type(" retained");
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("retained") && text.includes("Enter Save"),
      20_000,
    );
    jj(
      "--at-op",
      versions.operation,
      "--config",
      'user.name="Branch C"',
      "describe",
      "-r",
      `commit_id(${versions.seed.revisionId})`,
      "-m",
      "Third version\n\nthird body\n",
    );
    jj("status");
    const newDisplay = jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      `commit_id(${versions.chosen.revisionId})`,
      "-T",
      'change_id.short(8) ++ "/" ++ change_offset',
    ).trim();
    expect(newDisplay).not.toBe(chosenDisplay);
    const externalHead = repo.operation();
    const third = ref(
      `change_id(${versions.chosen.logicalId}) ~ commit_id(${versions.chosen.revisionId}) ~ commit_id(${versions.peer.revisionId})`,
    );
    expect(third.revisionId).not.toBe(versions.peer.revisionId);
    expect(third.revisionId).not.toBe(versions.chosen.revisionId);
    const thirdBefore = versions.metadata(third);
    await session.press("enter");
    await session.waitForText("History or your files changed after this preview was shown.", {
      timeout: 20_000,
    });
    await session.press("f3");
    await harness.waitForSnapshot(
      session,
      (text) =>
        text.includes("Enter Save") &&
        !text.includes("History or your files changed after this preview was shown."),
      20_000,
    );
    expect(repo.operation()).toBe(externalHead);
    await session.press("enter");
    await session.waitForText("Summary saved.", { timeout: 20_000 });
    expect(versions.metadata(third)).toBe(thirdBefore);
    expect(versions.metadata(versions.peer)).toBe(peerBefore);
    const selected = jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      `change_id(${versions.chosen.logicalId}) ~ commit_id(${third.revisionId}) ~ commit_id(${versions.peer.revisionId})`,
      "-T",
      "description",
    );
    expect(selected).toBe("Shared summary retained\n\nshared body\n");
    await session.press("q");
  },
);

nativeTest(
  "divergent E failure returns once and leaves both physical versions unchanged",
  async () => {
    const state = await openDivergentEditTest(80);
    const { session, repo, versions, peerBefore, launches } = state;
    const head = repo.operation();
    const selectedBefore = versions.metadata(versions.chosen);
    await session.press(["shift", "e"]);
    await session.waitForText("DIVERGENT_EDITOR_READY", { timeout: 20_000 });
    await session.press("f");
    await session.waitForText("Editor failed. Description unchanged.", { timeout: 20_000 });
    expect(repo.operation()).toBe(head);
    expect(versions.metadata(versions.chosen)).toBe(selectedBefore);
    expect(versions.metadata(versions.peer)).toBe(peerBefore);
    expect(readFileSync(launches, "utf8")).toBe("start\n");
    await session.press("escape");
    await session.press("q");
  },
);

nativeTest(
  "summary preparation keeps the unedited divergent peer row unchanged in every frame",
  async () => {
    const { session, peerDisplay } = await openDivergentEditTest(80);
    await session.press("e");
    await session.waitForText("Enter Save", { timeout: 20_000 });
    const peerLine = () =>
      session
        .getTerminalData()
        .lines.map((line) => line.spans.map((span) => span.text).join(""))
        .find((line) => line.includes(peerDisplay));
    const original = peerLine();
    expect(original).toBeDefined();
    const seen = new Set<string | undefined>();
    const unsubscribe = session.subscribe(() => seen.add(peerLine()));
    try {
      for (const char of "xyz") {
        await session.type(char);
        await Bun.sleep(250);
        await session.waitForText("Enter Save", { timeout: 20_000 });
      }
      expect(seen.size).toBeGreaterThan(0);
      expect([...seen]).toEqual([original]);
    } finally {
      unsubscribe();
    }
  },
);

for (const next of ["summary", "editor"] as const)
  nativeTest(
    `saved divergent selection opens the ${next} again without marking another revision`,
    async () => {
      const state = await openDivergentEditTest(80);
      const { session, versions, initial } = state;
      await session.press("e");
      await session.waitForText("Enter Save", { timeout: 20_000 });
      await session.type(" repeated edit");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("Shared summary repeated edit") && text.includes("Enter Save"),
        20_000,
      );
      await session.press("enter");
      await session.waitForText("Summary saved.", { timeout: 20_000 });
      const expected =
        "Shared summary repeated edit" + versions.raw.slice(versions.raw.indexOf("\n"));
      assertDivergentEditTestResult(state, expected);
      await session.press(next === "summary" ? "e" : ["shift", "e"]);
      const frame = await harness.waitForSnapshot(
        session,
        (text) =>
          text.includes("could not be resolved") ||
          text.includes(next === "summary" ? "Enter Save" : "DIVERGENT_EDITOR_READY"),
        20_000,
      );
      expect(frame).not.toContain("could not be resolved");
      if (next === "summary") {
        expect(frame).toContain(expected.split("\n")[0]!);
        expect(frame).toContain("Enter Save");
        await session.press("escape");
      } else {
        expect(readFileSync(initial, "utf8").startsWith(expected)).toBe(true);
        await session.press("s");
        await waitDivergentEditorReturnTest(session);
        assertDivergentEditTestResult(state, "Editor selected\n\ncomplete editor body\n");
      }
      await session.press("q");
    },
  );
