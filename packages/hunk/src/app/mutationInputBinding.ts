/** Binds a captured Describe preparation to the literal text the host confirmed. */
import { isValidUtf16, utf8Receipt } from "@hunk/vcs/utf8";
import type {
  ExtensionVcsDescribeRequest,
  ExtensionVcsMutationInvocation,
  ExtensionVcsMutationPreparation,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationProcessOutcome,
} from "../extension-api/types";

export type DescribeInputFailure = "invalid-encoding" | "payload-mismatch" | "wrong-terminal";

/** Copies intent before an extension can retain or mutate the caller's request. */
export function captureDescribeIntent(
  request: ExtensionVcsDescribeRequest,
): ExtensionVcsDescribeRequest | null {
  if (typeof request.description !== "string" || !isValidUtf16(request.description)) return null;
  return Object.freeze({
    kind: "describe",
    source: Object.freeze({
      revisionId: request.source.revisionId,
      ...(request.source.logicalId === undefined ? {} : { logicalId: request.source.logicalId }),
    }),
    originalObservationId: request.originalObservationId,
    description: request.description,
  });
}

/** Freezes a JSON-safe confirmation snapshot without retaining extension-owned objects. */
function freezeSnapshot<T>(value: T): T {
  const copy = structuredClone(value);
  const freeze = (item: unknown): void => {
    if (!item || typeof item !== "object" || Object.isFrozen(item)) return;
    for (const child of Object.values(item)) freeze(child);
    Object.freeze(item);
  };
  freeze(copy);
  return copy;
}

/** Registers initial and refreshed handles through the same immutable intent check. */
export function bindDescribePreparation(
  preparation: ExtensionVcsMutationPreparation,
  intent: ExtensionVcsDescribeRequest,
): { preparation: ExtensionVcsMutationPreparation; prepared?: ExtensionVcsMutationPrepared } {
  if (preparation.kind !== "ready") return { preparation };
  const received = preparation.prepared;
  const request = received.request;
  const expected = utf8Receipt(intent.description);
  const matches =
    typeof received.handleId === "string" &&
    received.handleId.trim().length > 0 &&
    request.kind === "describe" &&
    request.description === intent.description &&
    request.originalObservationId === intent.originalObservationId &&
    request.source.revisionId === intent.source.revisionId &&
    request.source.logicalId === intent.source.logicalId &&
    received.description === intent.description &&
    !received.isInteractive &&
    received.stdin?.encoding === expected.encoding &&
    received.stdin.byteLength === expected.byteLength &&
    received.stdin.sha256 === expected.sha256;
  if (!matches)
    return {
      preparation: {
        kind: "refused",
        code: "description-input-invalid",
        reason: "The description preparation did not match the submitted text.",
      },
    };
  const prepared = freezeSnapshot(received);
  return { preparation: { kind: "ready", prepared }, prepared };
}

/** Validates invocation input against the already-consumed host binding, never its own digest. */
export function validateDescribeInvocation(
  invocation: ExtensionVcsMutationInvocation,
  prepared: ExtensionVcsMutationPrepared | undefined,
  cwd: string,
): DescribeInputFailure | null {
  if (prepared?.request.kind !== "describe") {
    return invocation.stdin === undefined ? null : "payload-mismatch";
  }
  if (invocation.terminal !== "captured") return "wrong-terminal";
  if (invocation.stdin === undefined || invocation.cwd !== cwd) return "payload-mismatch";
  if (
    invocation.stdin.encoding !== "utf-8" ||
    typeof invocation.stdin.text !== "string" ||
    !isValidUtf16(invocation.stdin.text)
  )
    return "invalid-encoding";
  const receipt = utf8Receipt(invocation.stdin.text);
  return invocation.stdin.text === prepared.request.description &&
    receipt.byteLength === prepared.stdin?.byteLength &&
    receipt.sha256 === prepared.stdin.sha256
    ? null
    : "payload-mismatch";
}

/** Reports a fixed, payload-safe rejection before any native child starts. */
export function describeInputFailure(
  code: DescribeInputFailure,
  terminal: ExtensionVcsMutationInvocation["terminal"],
): ExtensionVcsMutationProcessOutcome {
  return {
    started: false,
    exitCode: null,
    signal: null,
    wasInterrupted: false,
    terminal,
    terminalRestored: true,
    text: "The description input could not be validated.",
    startFailure: { kind: "input-validation", code },
  };
}
