/** Carry only filesystem identities and native recognition across the disposable scan boundary. */
import type { NativeProvider, RepositoryResult } from "../../core/run/repositorySelection";
export type { NativeProvider, RepositoryResult } from "../../core/run/repositorySelection";
export interface DiscoveryLimits {
  directories: number;
  results: number;
  milliseconds: number;
}
export const DEFAULT_DISCOVERY_LIMITS: DiscoveryLimits = {
  directories: 20_000,
  results: 1_000,
  milliseconds: 10_000,
};
export interface DiscoveryWorkerRequest {
  hunkRepositoryDiscovery: true;
  root: string;
  directories: number;
  revalidate?: RepositoryResult;
}
export type DiscoveryWorkerMessage =
  | {
      kind: "candidate";
      path: string;
      canonicalPath: string;
      label: string;
      providers: NativeProvider[];
    }
  | { kind: "progress"; directories: number }
  | { kind: "issue"; reason: string }
  | { kind: "done"; reason?: string; failed?: boolean; directories?: number }
  | { kind: "revalidated"; valid: boolean };
