/** Traverse checkout directories without native children, Hunk config or extension execution. */
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { hasRepositoryMarker as hasGitMarker } from "@hunk/git/discovery-marker";
import { hasRepositoryMarker as hasJjMarker } from "@hunk/jj/discovery-marker";
import type { DiscoveryWorkerMessage, DiscoveryWorkerRequest, NativeProvider } from "./types";

const port = parentPort!;
const request = workerData as DiscoveryWorkerRequest;
const excluded = new Set([".git", ".jj", "node_modules"]);
/** Publish plain scan facts; the host alone starts and reaps native validators. */
function send(message: DiscoveryWorkerMessage) {
  port.postMessage(message);
}
/** Report filesystem failures as incomplete instead of quietly proving absence. */
function describe(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** Run one bounded lexical traversal, canonicalizing aliases before admission. */
export async function runDiscoveryWorker() {
  if (request.revalidate) {
    try {
      send({
        kind: "revalidated",
        valid: (await realpath(request.revalidate.path)) === request.revalidate.canonicalPath,
      });
    } catch {
      send({ kind: "revalidated", valid: false });
    }
    port.close();
    return;
  }
  const seen = new Set<string>();
  const pending = [resolve(request.root)];
  let count = 0;
  while (pending.length) {
    const path = pending.pop()!;
    let canonicalPath: string;
    try {
      canonicalPath = await realpath(path);
      if (excluded.has(basename(canonicalPath))) continue;
      if (seen.has(canonicalPath)) continue;
      if (count >= request.directories) {
        send({ kind: "done", directories: count, reason: "directory limit reached" });
        port.close();
        return;
      }
      seen.add(canonicalPath);
      count++;
    } catch (error) {
      if (path === resolve(request.root)) {
        send({ kind: "done", directories: count, failed: true, reason: describe(error) });
        port.close();
        return;
      }
      send({ kind: "issue", reason: describe(error) });
      continue;
    }
    let providers: NativeProvider[] = [];
    for (const [provider, inspect] of [
      ["jj", hasJjMarker],
      ["git", hasGitMarker],
    ] as const) {
      try {
        if (await inspect(canonicalPath)) providers.push(provider);
      } catch (error) {
        send({ kind: "issue", reason: describe(error) });
      }
    }
    if (providers.length) {
      const acknowledgement = new Promise<void>((done) => port.once("message", () => done()));
      send({
        kind: "candidate",
        path,
        canonicalPath,
        label: relative(request.root, path) || ".",
        providers,
      });
      await acknowledgement;
    }
    try {
      const entries = await readdir(canonicalPath, { withFileTypes: true });
      const directories: string[] = [];
      for (const entry of entries) {
        if (excluded.has(entry.name)) continue;
        if (entry.isDirectory()) directories.push(join(path, entry.name));
        else if (entry.isSymbolicLink()) {
          try {
            if ((await stat(join(path, entry.name))).isDirectory())
              directories.push(join(path, entry.name));
          } catch (error) {
            send({ kind: "issue", reason: describe(error) });
          }
        }
      }
      pending.push(...directories);
      // Keep the whole frontier ordered: DFS can choose a lexically later alias first.
      if (directories.length) pending.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    } catch (error) {
      if (path === resolve(request.root)) {
        send({ kind: "done", directories: count, failed: true, reason: describe(error) });
        port.close();
        return;
      }
      send({ kind: "issue", reason: describe(error) });
    }
    if (count % 100 === 0) send({ kind: "progress", directories: count });
  }
  send({ kind: "done", directories: count });
  port.close();
}
