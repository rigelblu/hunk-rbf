/** Describe private startup selection facts without filesystem, provider or renderer dependencies. */
import type { SessionThemeInitialization } from "../session/initialization";
import type { CliInput, CommonOptions, HistoryCommandInput } from "./commandInputs";
export type NativeProvider = "jj" | "git";
export interface RepositoryResult {
  path: string;
  canonicalPath: string;
  label: string;
  provider: NativeProvider;
  providers: NativeProvider[];
}
export interface RepositorySelectionPlan {
  kind: "repository-selection";
  input: CliInput | HistoryCommandInput;
  command: "log" | "diff" | "show";
  cwd: string;
  provider?: NativeProvider;
  /** The user's own theme setting, or `--theme`. A checkout's own theme is unknown until it's picked. */
  theme?: SessionThemeInitialization;
  recovery?: { results: readonly RepositoryResult[]; reason: string };
}
export type DiscoveryPhase =
  | "scanning"
  | "settling"
  | "complete"
  | "partial"
  | "failed"
  | "opening"
  | "cancelling"
  | "cancelled";
export interface DiscoverySnapshot {
  phase: DiscoveryPhase;
  results: readonly RepositoryResult[];
  directories: number;
  reason?: string;
  selected?: RepositoryResult;
}
/** Let the terminal consume one startup attempt without owning its I/O implementation. */
export interface RepositorySelectionController {
  subscribe(listener: () => void): () => void;
  getSnapshot(): DiscoverySnapshot;
  start(): void;
  open(result: RepositoryResult): Promise<void>;
  cancel(): Promise<void>;
  dispose(): Promise<void>;
}

/** Retain invocation-owned flags and discovery scope across private interactive checkout hosts. */
export interface RepositoryLaunchContext {
  invocationCwd: string;
  searchFolder?: string;
  entrypoint: string | URL;
  options: CommonOptions;
  history: Pick<HistoryCommandInput, "color" | "format" | "ascii">;
}
