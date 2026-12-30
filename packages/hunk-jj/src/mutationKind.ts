/**
 * Declares what one kind of history change supplies to the JJ mutation runner.
 *
 * A kind names the revisions it needs observed, turns a request into jj
 * arguments, words the confirm step and judges what was read back. The runner
 * owns every process, every read and the final check. A kind module stays
 * pure: it imports public extension types, this contract and import-free identity helpers.
 */
import type {
  ExtensionVcsDescribeReadback,
  ExtensionVcsMutationChange,
  ExtensionVcsMutationFacts,
  ExtensionVcsMutationKind,
  ExtensionVcsMutationProcessOutcome,
  ExtensionVcsMutationProjection,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationRevisionRef,
  ExtensionVcsMutationRevision,
  ExtensionVcsMutationVerdict,
} from "hunkdiff/extension";

/** Gives the pure Describe judge one consistent actual text/content observation. */
export interface JjDescribeJudgmentEvidence {
  description: ExtensionVcsDescribeReadback;
  content: "matches" | "different" | "unknown";
  consistent: boolean;
  /** Same unrecorded files as before the command, and neither a stale checkout nor moved Git refs. */
  isWorkingCopyUnchanged: boolean;
  /** Retain the full physical-origin correspondences used by the same content/text observation. */
  branches: { expected: ReadonlyMap<string, string>; actual: ReadonlyMap<string, string> } | null;
  /** Compare final cohort size with the confirmed cohort, so existing siblings are not new effects. */
  unexpectedTargetVersions?: boolean;
}

/** One file a revision changes, as JJ's own diff names it. */
export interface JjChangedFile {
  path: string;
  /** Where a renamed file came from. */
  previousPath?: string;
  isDeleted: boolean;
}
/** The files of the revisions a kind asked about, by commit id. */
export type JjChangedFiles = ReadonlyMap<string, readonly JjChangedFile[]>;

/** A revision named in a kind's arguments. The runner substitutes the id form. */
export interface JjRevisionArgument {
  revision: ExtensionVcsMutationRevisionRef;
}
/** The lowest of several revisions, so that one on top of another stays there. */
export interface JjRootsArgument {
  rootsOf: readonly ExtensionVcsMutationRevisionRef[];
}
export type JjMutationArgument = string | JjRevisionArgument | JjRootsArgument;

/** Why the kind will not run this request. */
export interface JjMutationRefusal {
  /** One sentence the user reads, without jj's wording. */
  refused: string;
  /** jj's own text, when you have it. The runner fills it from a failed dry run when you leave it out. */
  providerText?: string;
}

/** How this request runs. */
export interface JjMutationPlan {
  /** The jj arguments after `jj`, without global flags. The runner adds those. */
  args: readonly JjMutationArgument[];
  /** dry-run: the runner runs `args` with `--no-integrate-operation` and reads the change. facts-only: no dry run, because the command needs the user's input. */
  preview: "dry-run" | "facts-only";
  /** Substitute noninteractive arguments only for the non-integrating content preview. */
  previewArgs?: readonly JjMutationArgument[];
  /** The command needs the terminal. The runner hands it over for the whole command. */
  interactive: boolean;
  /** The composed description, when the kind writes one. */
  description?: string;
  /** Literal input shared by the native preview and the confirmed Apply. */
  stdin?: { encoding: "utf-8"; text: string };
}

/** Private exact-source proof, including an attested working-copy snapshot when needed. */
export interface JjAbandonCommand {
  change: ExtensionVcsMutationChange;
  source: ExtensionVcsMutationRevision;
}

/** Binds a recovery handle to full native identities, never its newly created preview operation. */
export interface JjRecoveryProof {
  targetOperationId: string;
  restoredOperationId: string;
  targetDescription: string;
  /** True when Undo's target only recorded working-copy edits; Redo's proof is always false. */
  targetIsSnapshot: boolean;
}

/** What the dry run gave. `text` is jj's own output in every case. */
export type JjDryRun =
  | {
      kind: "change";
      change: ExtensionVcsMutationChange;
      /** Exact command edge, excluding its preceding working-copy snapshot. Private Abandon proof. */
      abandonCommand?: JjAbandonCommand;
      /** This workspace's working copy after an Edit, which moves `@` without rewriting anything. */
      workingCopy?: ExtensionVcsMutationRevision | null;
      /** Independently resolved native recovery target and restored state. */
      recovery?: JjRecoveryProof;
      /**
       * Recovery's question, from JJ's words: the operation named by change ids, where those ids
       * sit in `subject`, and JJ's own warnings.
       */
      recoveryQuestion?: {
        subject: string;
        changeIds: NonNullable<ExtensionVcsMutationProjection["changeIds"]>;
        jjWarnings: string[];
      };
      text: string;
    }
  /** jj exited 0 and named no operation. Call it a no-op only when you recognise `text`; otherwise refuse. */
  | { kind: "no-operation"; text: string }
  | { kind: "failed"; exitCode: number | null; text: string };

export interface JjMutationKind<Kind extends ExtensionVcsMutationKind = ExtensionVcsMutationKind> {
  readonly kind: Kind;
  /** The revisions the runner observes for this request. `facts.revisions` holds them in this order. */
  revisions(
    request: Extract<ExtensionVcsMutationRequest, { kind: Kind }>,
  ): readonly ExtensionVcsMutationRevisionRef[];
  /**
   * Name the commits whose changed files `project` and `judge` need, for a dry run's change and for
   * the real one. Null: this request needs none.
   */
  changedFilesOf?(input: {
    request: Extract<ExtensionVcsMutationRequest, { kind: Kind }>;
    facts: ExtensionVcsMutationFacts;
    change: ExtensionVcsMutationChange;
  }): readonly string[] | null;
  /** Check the request against the facts. Return the plan, or a refusal. */
  plan(input: {
    request: Extract<ExtensionVcsMutationRequest, { kind: Kind }>;
    facts: ExtensionVcsMutationFacts;
  }): JjMutationPlan | JjMutationRefusal;
  /** Word the confirm step. `dryRun` is null for a facts-only plan. */
  project(input: {
    request: Extract<ExtensionVcsMutationRequest, { kind: Kind }>;
    facts: ExtensionVcsMutationFacts;
    plan: JjMutationPlan;
    dryRun: JjDryRun | null;
    /** What `changedFilesOf` asked for, as the dry run left it. */
    changedFiles?: JjChangedFiles;
    /** The exact selected branch resolved through the complete native Describe correspondence. */
    descriptionRevision?: ExtensionVcsMutationRevision;
  }): ExtensionVcsMutationProjection | JjMutationRefusal;
  /** Judge what was read back. Compare `change` with `preview` to word a difference. */
  judge(input: {
    request: Extract<ExtensionVcsMutationRequest, { kind: Kind }>;
    facts: ExtensionVcsMutationFacts;
    plan: JjMutationPlan;
    process: ExtensionVcsMutationProcessOutcome;
    /** What the confirm step showed. Null for a facts-only plan. */
    preview: ExtensionVcsMutationChange | null;
    /** Null when the read-back failed. Return `unexpected`, with a headline saying the result could not be read back. */
    change: ExtensionVcsMutationChange | null;
    /** Exact owned command edge for Abandon. Null means it could not be attested. */
    abandonCommand?: JjAbandonCommand | null;
    /** What `changedFilesOf` asked for, as the run left it. Null when it could not be read. */
    changedFiles?: JjChangedFiles | null;
    /** This workspace's working copy after an Edit. Null when it could not be read. */
    workingCopy?: ExtensionVcsMutationRevision | null;
    /** Recovery attestation read after dispatch, compared with the confirmed proof. */
    recovery?: { confirmed: JjRecoveryProof; actual: JjRecoveryProof | null };
    /** Same-operation description/content proof, present only for Describe. */
    describeEvidence?: JjDescribeJudgmentEvidence;
  }): ExtensionVcsMutationVerdict;
}

/** Tells a refusal from a plan or a projection. */
export function isJjMutationRefusal(value: object): value is JjMutationRefusal {
  return "refused" in value;
}
