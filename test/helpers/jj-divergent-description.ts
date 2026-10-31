/** Creates equal-content native forks so description tests cannot confuse logical and physical identity. */
import { expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface TestDescriptionRevisionRef {
  revisionId: string;
  logicalId: string;
}
interface TestDescriptionRepo {
  cwd: string;
  jj(...args: string[]): string;
  ref(revset: string): TestDescriptionRevisionRef;
}

/** Forks one clean revision with distinct native committers and keeps its peer as the working copy. */
export function createTestDivergentDescriptionVersions(repo: TestDescriptionRepo) {
  const raw = "Shared summary\n\nshared body\n";
  const seed = repo.ref("@");
  expect(
    repo.jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      `commit_id(${seed.revisionId})`,
      "-T",
      "description",
    ),
  ).not.toBe(raw);
  const operation = repo
    .jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id")
    .trim();
  repo.jj(
    "--config",
    'user.name="Branch A"',
    "describe",
    "-r",
    `commit_id(${seed.revisionId})`,
    "-m",
    raw,
  );
  const chosen = repo.ref("@");
  repo.jj(
    "--at-op",
    operation,
    "--config",
    'user.name="Branch B"',
    "describe",
    "-r",
    `commit_id(${seed.revisionId})`,
    "-m",
    raw,
  );
  repo.jj("status");
  const ids = repo
    .jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      `change_id(${seed.logicalId})`,
      "-T",
      'commit_id ++ "\\n"',
    )
    .trim()
    .split("\n");
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
  expect(ids).toContain(chosen.revisionId);
  const peer = repo.ref(`commit_id(${ids.find((id) => id !== chosen.revisionId)!})`);
  repo.jj("edit", "-r", `commit_id(${peer.revisionId})`);
  expect(repo.ref("@")).toEqual(peer);
  expect(
    repo
      .jj(
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        `change_id(${seed.logicalId})`,
        "-T",
        'if(divergent, "true", "false") ++ "\\n"',
      )
      .trim()
      .split("\n"),
  ).toEqual(["true", "true"]);
  const metadata = (source: Pick<TestDescriptionRevisionRef, "revisionId">) =>
    repo.jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      `commit_id(${source.revisionId})`,
      "-T",
      "json(self)",
    );
  const tree = (source: Pick<TestDescriptionRevisionRef, "revisionId">) =>
    repo.jj(
      "--ignore-working-copy",
      "file",
      "list",
      "-r",
      `commit_id(${source.revisionId})`,
      "-T",
      '"[" ++ stringify(path).escape_json() ++ "," ++ file_type.escape_json() ++ "," ++ executable ++ "," ++ stringify(normal_value).escape_json() ++ "]\\n"',
    );
  expect(tree(chosen)).toBe(tree(peer));
  expect(JSON.parse(metadata(chosen)).description).toBe(raw);
  expect(JSON.parse(metadata(peer)).description).toBe(raw);
  return { chosen, peer, raw, metadata, tree, seed, operation };
}

/** Adds a merge across the physical forks and a conflicted bookmark naming both versions. */
export function createTestDivergentDescriptionGraph(repo: TestDescriptionRepo) {
  const versions = createTestDivergentDescriptionVersions(repo);
  repo.jj("new", `commit_id(${versions.chosen.revisionId})`, "-m", "left descendant");
  writeFileSync(join(repo.cwd, "left.txt"), "left branch bytes\n");
  repo.jj("status");
  const left = repo.ref("@");
  repo.jj("new", `commit_id(${versions.peer.revisionId})`, "-m", "right descendant");
  writeFileSync(join(repo.cwd, "right.txt"), "right branch bytes\n");
  repo.jj("status");
  const right = repo.ref("@");
  repo.jj("new", left.revisionId, right.revisionId, "-m", "merged descendants");
  const merge = repo.ref("@");
  const members = [versions.chosen, versions.peer, left, right, merge];
  const names = ["selected", "peer", "left", "right", "merge"];
  members.forEach((ref, i) =>
    repo.jj("bookmark", "create", names[i]!, "-r", `commit_id(${ref.revisionId})`),
  );
  const operation = repo
    .jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id")
    .trim();
  repo.jj("bookmark", "create", "both-versions", "-r", `commit_id(${versions.chosen.revisionId})`);
  repo.jj(
    "--at-op",
    operation,
    "bookmark",
    "create",
    "both-versions",
    "-r",
    `commit_id(${versions.peer.revisionId})`,
  );
  repo.jj("status");
  const bookmarks = () =>
    repo
      .jj(
        "--ignore-working-copy",
        "bookmark",
        "list",
        "-T",
        'name ++ "\\t" ++ if(remote, remote, "") ++ "\\t" ++ if(conflict, "true", "false") ++ "\\t" ++ added_targets.map(|c| c.commit_id()).join(" ") ++ "\\n"',
      )
      .trim()
      .split("\n")
      .map((line) => {
        const [name, remote, conflict, targets] = line.split("\t");
        return {
          name: name!,
          remote: remote!,
          conflict: conflict === "true",
          targets: targets!.split(" ").sort(),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  expect(bookmarks().find((b) => b.name === "both-versions" && b.remote === "")).toEqual({
    name: "both-versions",
    remote: "",
    conflict: true,
    targets: [versions.chosen.revisionId, versions.peer.revisionId].sort(),
  });
  const before = members.map((ref) => ({
    ...ref,
    value: JSON.parse(versions.metadata(ref)),
    tree: versions.tree(ref),
  }));
  const beforeBookmarks = bookmarks();
  return {
    ...versions,
    assertAfter(selectedRevisionId: string, description: string) {
      const current = [
        repo.ref(`commit_id(${selectedRevisionId})`),
        versions.peer,
        repo.ref(`change_id(${left.logicalId})`),
        repo.ref(`change_id(${right.logicalId})`),
        repo.ref(`change_id(${merge.logicalId})`),
      ];
      const mapped = new Map(members.map((ref, i) => [ref.revisionId, current[i]!.revisionId]));
      current.forEach((ref, i) => {
        const old = before[i]!;
        const actual = JSON.parse(versions.metadata(ref));
        expect(ref.logicalId).toBe(old.logicalId);
        expect(versions.tree(ref)).toBe(old.tree);
        expect(actual.author).toEqual(old.value.author);
        expect(actual.description).toBe(i === 0 ? description : old.value.description);
        expect(actual.parents).toEqual(old.value.parents.map((id: string) => mapped.get(id) ?? id));
        if (i === 1 || i === 3) expect(versions.metadata(ref)).toBe(JSON.stringify(old.value));
        else expect(ref.revisionId).not.toBe(old.revisionId);
      });
      expect(bookmarks()).toEqual(
        beforeBookmarks.map((b) => ({
          ...b,
          targets: b.targets.map((id) => (b.remote ? id : (mapped.get(id) ?? id))).sort(),
        })),
      );
      expect(repo.ref("@")).toEqual(current[4]!);
      expect(
        repo
          .jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            `change_id(${versions.chosen.logicalId})`,
            "-T",
            'commit_id ++ "\\n"',
          )
          .trim()
          .split("\n")
          .sort(),
      ).toEqual([selectedRevisionId, versions.peer.revisionId].sort());
    },
  };
}

/** Configures a verifiable native SSH force-signing policy for this disposable repository. */
export function configureTestDescriptionSigning(repo: { root: string; config: string }) {
  const key = join(repo.root, "divergent-signing-key");
  const generated = Bun.spawnSync(
    ["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(generated.exitCode).toBe(0);
  const allowed = join(repo.root, "divergent-allowed-signers");
  writeFileSync(allowed, `test@example.com ${readFileSync(`${key}.pub`, "utf8")}`);
  const config = readFileSync(repo.config, "utf8");
  expect(config).toContain('behavior="drop"');
  writeFileSync(
    repo.config,
    config.replace(
      'behavior="drop"',
      `behavior="force"\nbackend="ssh"\nkey=${JSON.stringify(key)}\nbackends.ssh.allowed-signers=${JSON.stringify(allowed)}`,
    ),
  );
}
