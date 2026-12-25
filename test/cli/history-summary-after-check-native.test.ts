/** Place in test/cli/: observe the actual post-final-check race for the provider-selected native address. */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createJjRecoveryTestRepo } from "../helpers/jjRecoveryTestRepo";
import { createJjMutationCapability } from "../../packages/hunk-jj/src/mutationRunner";
import { JJ_DESCRIBE_VERSION } from "../../packages/hunk-jj/src/mutationDescribeProfile";
import {
  createHistoryMutationCoordinator,
  runCapturedMutationCommand,
} from "../../packages/hunk/src/app/mutationCoordinator";
const nativeTest = process.platform === "darwin" && Bun.which("jj") ? test : test.skip;

for (const divergent of [false, true])
  nativeTest(
    `review: post-final-check native Describe race reports actual selected-address effects, divergent=${divergent}`,
    async () => {
      const repo = createJjRecoveryTestRepo();
      const originalRaw = "Original summary\n\nORIGINAL BODY END\n";
      const externalRaw = "External summary\n\nEXTERNAL CURRENT BODY END\n";
      const siblingRaw = "Sibling summary\n\nSIBLING BODY END\n";
      const submitted = "User summary\n\nORIGINAL BODY END\n";
      let dispatches = 0;
      const captured: {
        args: string[];
        beforeHeads: string[];
        externalHeads: string[];
        processStarted?: boolean;
        exitCode?: number | null;
      }[] = [];
      const heads = () => readdirSync(join(repo.dir, ".jj", "repo", "op_heads", "heads")).sort();
      /** Read every requested fact at an explicit operation without a working-copy snapshot or head merge. */
      const query = (head: string, expression: string, template: string) => {
        const result = Bun.spawnSync(
          [
            "jj",
            "--no-pager",
            "--color",
            "never",
            "--ignore-working-copy",
            "--at-op",
            head,
            "log",
            "--no-graph",
            "-r",
            expression,
            "-T",
            template,
          ],
          { cwd: repo.dir, env: repo.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
        );
        if (result.exitCode !== 0)
          throw new Error(`Independent pinned oracle failed: ${result.stderr.toString()}`);
        return result.stdout.toString();
      };
      /** Inventory visible raw versions at each physical operation head, then prove that the oracle changed no heads. */
      const observe = (logicalId: string) => {
        const before = heads();
        const inventories = before.map((head) => ({
          head,
          rows: query(
            head,
            `change_id(${logicalId})`,
            'commit_id ++ "\\t" ++ description.escape_json() ++ "\\n"',
          )
            .split("\n")
            .filter(Boolean)
            .map((row) => {
              const split = row.indexOf("\t");
              if (split < 0) throw new Error("Expected native oracle separator");
              return {
                revisionId: row.slice(0, split),
                description: JSON.parse(row.slice(split + 1)) as string,
              };
            }),
        }));
        expect(heads()).toEqual(before);
        return inventories;
      };
      let host: ReturnType<typeof createHistoryMutationCoordinator> | undefined;
      try {
        const nativeVersion = repo.run(["--version"]);
        expect(nativeVersion).toBe(`jj ${JJ_DESCRIBE_VERSION}`);
        repo.run(["describe", "-m", originalRaw]);
        let initialHeads = heads();
        expect(initialHeads).toHaveLength(1);
        const [seedId, logicalId] = query(
          initialHeads[0]!,
          "@",
          'commit_id ++ "\\t" ++ change_id',
        ).split("\t");
        if (!seedId || !logicalId) throw new Error("Missing independent exact/logical identity");
        if (divergent) {
          const operation = initialHeads[0]!;
          repo.run([
            "--ignore-working-copy",
            "--at-op",
            operation,
            "describe",
            "-r",
            seedId,
            "-m",
            "Temporary left\n",
          ]);
          repo.run([
            "--ignore-working-copy",
            "--at-op",
            operation,
            "describe",
            "-r",
            seedId,
            "-m",
            siblingRaw,
          ]);
          // Deliberate fixture construction: merge the two setup operation heads before the guarded observation starts.
          repo.run([
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            `change_id(${logicalId})`,
            "-T",
            "commit_id",
          ]);
          const left = observe(logicalId)
            .flatMap((entry) => entry.rows)
            .find((row) => row.description === "Temporary left\n");
          if (!left) throw new Error("Divergent setup lacks its intended left version");
          repo.run(["--ignore-working-copy", "describe", "-r", left.revisionId, "-m", originalRaw]);
          initialHeads = heads();
          expect(initialHeads).toHaveLength(1);
        }
        const initialVersions = observe(logicalId).flatMap((entry) => entry.rows);
        const originalVersion = initialVersions.find((row) => row.description === originalRaw);
        if (!originalVersion) throw new Error("Missing original raw fixture version");
        const revisionId = originalVersion.revisionId;
        expect(initialVersions).toHaveLength(divergent ? 2 : 1);
        host = createHistoryMutationCoordinator({
          capability: createJjMutationCapability({ env: repo.env }),
          cwd: repo.dir,
          runCaptured: async (invocation, signal) => {
            dispatches++;
            const record = {
              args: [...invocation.args],
              beforeHeads: heads(),
              externalHeads: [] as string[],
              processStarted: undefined as boolean | undefined,
              exitCode: undefined as number | null | undefined,
            };
            captured.push(record);
            // Final checks have completed. Do not modify the provider-selected address or invocation.
            repo.run(["--ignore-working-copy", "describe", "-r", revisionId, "-m", externalRaw]);
            record.externalHeads = heads();
            expect(
              observe(logicalId)
                .flatMap((entry) => entry.rows)
                .some((row) => row.description === externalRaw),
            ).toBe(true);
            const actual = await runCapturedMutationCommand(invocation, signal, { env: repo.env });
            record.processStarted = actual.started;
            record.exitCode = actual.exitCode;
            return actual;
          },
        });
        const original = await host.descriptions!.read({ revisionId, logicalId });
        if (original.kind !== "read") {
          expect(divergent).toBe(true);
          expect(dispatches).toBe(0);
          expect(original.kind).toBe("unsupported");
          expect(original.completion?.settlement.kind).toBe("settled");
          expect(host.hasUnsettledReads()).toBe(false);
          expect(heads()).toEqual(initialHeads);
          return;
        }
        expect(original.observation.revision.description).toBe(originalRaw);
        const prepared = await host.prepare({
          kind: "describe",
          source: { revisionId, logicalId },
          originalObservationId: original.observation.observationId,
          description: submitted,
        });
        if (prepared.kind !== "ready") {
          expect(divergent).toBe(true);
          expect(prepared.kind).toBe("refused");
          expect(dispatches).toBe(0);
          return;
        }
        expect(heads()).toEqual(initialHeads);
        const actual = await host.apply(prepared.prepared.handleId, new AbortController().signal);
        const after = observe(logicalId);
        const versions = [
          ...new Map(
            after.flatMap((entry) => entry.rows).map((row) => [row.revisionId, row]),
          ).values(),
        ];
        const externalOperationVersions = captured[0]!.externalHeads.flatMap((head) =>
          query(head, `change_id(${logicalId})`, 'description.escape_json() ++ "\\n"')
            .split("\n")
            .filter(Boolean)
            .map((row) => JSON.parse(row) as string),
        );
        expect(dispatches).toBe(1);
        expect(captured[0]!.processStarted).toBe(true);
        expect(actual.kind).toBe("ran");
        if (actual.kind !== "ran") return;
        expect(actual.verdict.outcome).toBe("unexpected");
        expect(actual).toMatchObject({
          description: {
            kind: "read",
            comparison: "exact",
            revision: { logicalId, description: submitted },
          },
        });
        expect(actual.change.kind).toBe("read");
        if (actual.change.kind !== "read")
          throw new Error("Expected authoritative actual operation inventory");
        expect(actual.change.value.operations.map((operation) => operation.isOwn)).toEqual([
          false,
          true,
        ]);
        expect(captured[0]!.args).toContain(
          divergent ? `commit_id(${revisionId})` : `change_id(${logicalId})`,
        );
        expect(externalOperationVersions).toContain(externalRaw);
        if (captured[0]!.exitCode === 0) {
          expect(versions.some((row) => row.description === submitted)).toBe(true);
          if (divergent) {
            expect(versions.some((row) => row.description === externalRaw)).toBe(true);
            expect(versions.some((row) => row.description === siblingRaw)).toBe(true);
            expect(versions).toHaveLength(3);
          } else {
            // Native logical addressing may overwrite a concurrent body; the result must stay unexpected.
            expect(versions).toHaveLength(1);
            expect(versions[0]!.description).toBe(submitted);
          }
        } else expect(versions.some((row) => row.description === externalRaw)).toBe(true);
        expect(heads()).toEqual(after.map((entry) => entry.head));
        await host.descriptions!.dispose(original.observation.observationId);
      } finally {
        await host?.close();
        repo.dispose();
      }
    },
    60000,
  );
