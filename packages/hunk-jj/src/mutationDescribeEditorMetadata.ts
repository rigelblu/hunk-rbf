/** Reads private native metadata for editor authoring without broadening the public revision model. */
import { isAbsolute } from "node:path";
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { JjDescribeContentError, type JjDescribeContentScope } from "./mutationDescribeContent";

type Read = (args: readonly string[]) => Promise<string>;
type Setting = (name: string) => Promise<string | undefined>;
type Helper = (args: readonly string[], stdin?: Uint8Array) => Promise<string>;
interface SignatureIdentity {
  name: string;
  email: string;
  timestamp: string;
}
export interface EditorMetadata {
  revisionId: string;
  logicalId: string;
  author: SignatureIdentity;
  committer: SignatureIdentity;
  signed: boolean;
}
export interface EditorMetadataPolicy {
  name: string;
  email: string;
  behavior: "drop" | "keep" | "own" | "force";
  backend: "none" | "ssh";
  fingerprint?: string;
}

/** Read a bounded regular public verifier file; never retain a descriptor after preflight. */
async function readAllowedSigners(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new JjDescribeContentError();
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    const size = stat.size;
    if (!stat.isFile() || size > 1024 * 1024) throw new JjDescribeContentError();
    const bytes = new Uint8Array(size + 1);
    const read = await file.read(bytes, 0, bytes.length, 0);
    if (read.bytesRead !== size || (await file.stat()).size !== size)
      throw new JjDescribeContentError();
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
  } finally {
    await file.close();
  }
}

const TEMPLATE =
  '\'{"c":\' ++ json(self) ++ \',"a":\' ++ author.timestamp().format("%Y-%m-%dT%H:%M:%S%.f%:z").escape_json() ++ \',"m":\' ++ committer.timestamp().format("%Y-%m-%dT%H:%M:%S%.f%:z").escape_json() ++ \',"s":\' ++ if(signature, "true", "false") ++ \'}\'';

/** Reads metadata at the same immutable operation and exact revisions as the content witnesses. */
export async function readEditorMetadata(
  read: Read,
  operation: string,
  scope: JjDescribeContentScope,
): Promise<EditorMetadata[]> {
  const result: EditorMetadata[] = [];
  for (const witness of scope.witnesses) {
    const text = await read([
      "--at-op",
      operation,
      "log",
      "--no-graph",
      "-r",
      `commit_id(${witness.revisionId})`,
      "-T",
      TEMPLATE,
    ]);
    const value = JSON.parse(text);
    const c = value?.c;
    if (
      !c ||
      c.commit_id !== witness.revisionId ||
      c.change_id !== witness.logicalId ||
      c.description !== witness.description ||
      typeof value.s !== "boolean" ||
      typeof value.a !== "string" ||
      typeof value.m !== "string" ||
      !c.author ||
      !c.committer ||
      !Array.isArray(c.parents) ||
      [c.author.name, c.author.email, c.committer.name, c.committer.email].some(
        (item) => typeof item !== "string",
      )
    )
      throw new JjDescribeContentError();
    result.push({
      revisionId: c.commit_id,
      logicalId: c.change_id,
      author: { name: c.author.name, email: c.author.email, timestamp: value.a },
      committer: { name: c.committer.name, email: c.committer.email, timestamp: value.m },
      signed: value.s,
    });
  }
  return result;
}

/** Computes whether native JJ will sign a rewritten member under the admitted policy. */
function expectsSignature(policy: EditorMetadataPolicy, before: EditorMetadata): boolean {
  return (
    policy.backend !== "none" &&
    (policy.behavior === "force" ||
      (before.author.email === policy.email &&
        (policy.behavior === "own" || (policy.behavior === "keep" && before.signed))))
  );
}

/** Captures effective native identity/signing policy, using only a noninteractive SSH fingerprint read. */
export async function readEditorMetadataPolicy(
  setting: Setting,
  helper: Helper,
  before: readonly EditorMetadata[],
): Promise<EditorMetadataPolicy> {
  const name = await setting("user.name"),
    email = await setting("user.email");
  const behavior = (await setting("signing.behavior")) ?? "drop";
  // Under `drop` JJ signs nothing, whatever program is set up.
  const backend = behavior === "drop" ? "none" : ((await setting("signing.backend")) ?? "none");
  if (
    name === undefined ||
    email === undefined ||
    !["drop", "keep", "own", "force"].includes(behavior) ||
    !["none", "ssh"].includes(backend)
  )
    throw new JjDescribeContentError();
  const policy: EditorMetadataPolicy = {
    name,
    email,
    behavior: behavior as EditorMetadataPolicy["behavior"],
    backend: backend as EditorMetadataPolicy["backend"],
  };
  if (!before.some((witness) => expectsSignature(policy, witness))) return policy;
  const key = await setting("signing.key");
  const program = (await setting("signing.backends.ssh.program")) ?? "ssh-keygen";
  if (!key || !["ssh-keygen", "/usr/bin/ssh-keygen"].includes(program))
    throw new JjDescribeContentError();
  const publicKey = /^(ssh-|ecdsa-|sk-)/.test(key);
  if (!publicKey && !isAbsolute(key)) throw new JjDescribeContentError();
  const output = await helper(
    [program, "-lf", publicKey ? "-" : key],
    publicKey ? new TextEncoder().encode(`${key}\n`) : undefined,
  );
  const lines = output.trim().split(/\r?\n/);
  const fingerprint = lines[0]?.split(/\s+/)[1];
  if (lines.length !== 1 || !fingerprint || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint))
    throw new JjDescribeContentError();
  // Native `good` readback needs an admitted verifier, not merely a signing key.
  const allowed = await setting("signing.backends.ssh.allowed-signers");
  const revoked = await setting("signing.backends.ssh.revocation-list");
  if (!allowed || revoked) throw new JjDescribeContentError();
  const principals = new Set<string>();
  for (const line of (await readAllowedSigners(allowed)).split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const row = line.trim().split(/\s+/);
    if (
      row.length < 3 ||
      !/^(?:ssh-|ecdsa-|sk-)/.test(row[1]!) ||
      row[0]!.split(",").some((principal) => !principal || /[!*?\\]/.test(principal))
    )
      throw new JjDescribeContentError();
    const keyText = `${row[1]} ${row[2]}\n`;
    const verified = (await helper([program, "-lf", "-"], new TextEncoder().encode(keyText)))
      .trim()
      .split(/\s+/)[1];
    if (verified === fingerprint)
      for (const principal of row[0]!.split(",")) principals.add(principal);
  }
  if (!principals.has(policy.email)) throw new JjDescribeContentError();
  return { ...policy, fingerprint };
}

/** Names the revisions whose author time JJ resets when it rewrites them: empty and undescribed. */
export function discardableRevisions(scope: JjDescribeContentScope): ReadonlySet<string> {
  return new Set(
    scope.witnesses
      .filter((witness) => witness.isEmpty && witness.description === "")
      .map((witness) => witness.revisionId),
  );
}

/** Checks every original author, admitted native rewrite identity/time and configured signature. */
export async function editorMetadataMatches(
  read: Read,
  operation: string,
  before: readonly EditorMetadata[],
  actual: readonly EditorMetadata[],
  policy: EditorMetadataPolicy,
  start: number,
  end: number,
  correspondence: ReadonlyMap<string, string>,
  discardable: ReadonlySet<string>,
): Promise<boolean> {
  if (end < start || before.length !== actual.length) return false;
  const originals = new Map(before.map((item) => [item.revisionId, item]));
  if (
    originals.size !== before.length ||
    new Set(actual.map((item) => item.revisionId)).size !== actual.length
  )
    return false;
  for (const member of actual) {
    const origin = correspondence.get(member.revisionId);
    const original = origin ? originals.get(origin) : undefined;
    if (!original || member.logicalId !== original.logicalId) return false;
    // JJ does this for the described revision and for each one it rebases, when its owner is the author.
    const resetsAuthorTime =
      discardable.has(original.revisionId) &&
      original.author.name === policy.name &&
      original.author.email === policy.email &&
      member.author.name === original.author.name &&
      member.author.email === original.author.email &&
      member.author.timestamp === member.committer.timestamp;
    if (!resetsAuthorTime && JSON.stringify(member.author) !== JSON.stringify(original.author))
      return false;
    if (member.revisionId === original.revisionId) {
      if (JSON.stringify(member) !== JSON.stringify(original)) return false;
      continue;
    }
    const timestamp = Date.parse(member.committer.timestamp);
    if (
      member.committer.name !== policy.name ||
      member.committer.email !== policy.email ||
      !Number.isFinite(timestamp) ||
      timestamp < Math.floor(start / 1000) * 1000 ||
      timestamp > Math.floor(end / 1000) * 1000 ||
      member.signed !== expectsSignature(policy, original)
    )
      return false;
    if (member.signed) {
      const text = await read([
        "--at-op",
        operation,
        "log",
        "--no-graph",
        "-r",
        `commit_id(${member.revisionId})`,
        "-T",
        "'{\"key\":' ++ signature.key().escape_json() ++ ',\"status\":' ++ signature.status().escape_json() ++ '}'",
      ]);
      const signature = JSON.parse(text);
      if (signature.status === "unknown" || !signature.key) throw new JjDescribeContentError();
      if (signature.key !== policy.fingerprint || signature.status !== "good") return false;
    }
  }
  return true;
}
