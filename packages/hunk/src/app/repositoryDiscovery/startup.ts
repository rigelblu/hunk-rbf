/** Adapt only native CLI startup; embedded, delegated and existing repository contexts keep their owners. */
import { resolve } from "node:path";
import { isInsideBareRepository } from "@hunk/git/discovery-marker";
import type { CliInput, HistoryCommandInput } from "../../core/run/commandInputs";
import { collectSessionCustomThemes } from "../../core/theme/customThemes";
import { detectVcs, extendVcsCatalog } from "../../core/vcs";
import type { VcsCatalog } from "../../core/vcs/types";
import { resolveExtensionVcsAdapters } from "../../extensions/apply";
import { expandHomePath } from "../../extensions/discovery";
import type { ResolvedConfiguredExtensions } from "../extensionBootstrap";
import type { NativeProvider } from "./types";

import type { RepositorySelectionPlan } from "../../core/run/repositorySelection";
export type { RepositorySelectionPlan } from "../../core/run/repositorySelection";
/** Decide absence using the full original-cwd catalog, never the native markers alone. */
export function repositorySelectionPlan(
  input: CliInput | HistoryCommandInput,
  resolved: ResolvedConfiguredExtensions,
  cwd: string,
  baseCatalog: VcsCatalog,
) {
  if (input.kind !== "history" && input.kind !== "vcs" && input.kind !== "show") return;
  const explicit =
    (input.kind === "history" ? input.vcs : input.options.vcs) ?? resolved.configured.explicitVcsId;
  if (explicit && explicit !== "git" && explicit !== "jj") return;
  if (resolved.extensions.pendingTrustRepoRoot) return;
  const catalog = extendVcsCatalog(
    baseCatalog,
    resolveExtensionVcsAdapters(resolved.extensions.registry, baseCatalog).adapters,
  );
  if (detectVcs(cwd, catalog)) return;
  // A bare repository has commits to show but no working tree, so only a plain `diff` needs another.
  const readsCommits = input.kind !== "vcs" || Boolean(input.range || input.rangeEndpoints);
  if (explicit !== "jj" && readsCommits && isInsideBareRepository(cwd)) return;
  return {
    kind: "repository-selection",
    input,
    command: input.kind === "history" ? "log" : input.kind === "vcs" ? "diff" : "show",
    cwd,
    provider: explicit as NativeProvider | undefined,
    theme: {
      configuredPreference: resolved.configured.userTheme?.preference,
      customThemes: collectSessionCustomThemes(
        resolved.configured.userTheme?.customThemes,
        resolved.extensions.registry.themes,
      ).themes,
    },
  } satisfies RepositorySelectionPlan;
}
/** Keep CLI supplied files at invocation cwd while repository pathspecs remain provider input. */
export function anchorRepositorySelectionInput(
  input: RepositorySelectionPlan["input"],
  cwd: string,
): RepositorySelectionPlan["input"] {
  const extensions = (paths?: string[]) => paths?.map((path) => resolve(cwd, expandHomePath(path)));
  if (input.kind === "history")
    return { ...input, extensionPaths: extensions(input.extensionPaths) ?? [] };
  return {
    ...input,
    options: {
      ...input.options,
      ...(input.options.agentContext && input.options.agentContext !== "-"
        ? { agentContext: resolve(cwd, input.options.agentContext) }
        : {}),
      ...(input.options.extensionPaths
        ? { extensionPaths: extensions(input.options.extensionPaths) }
        : {}),
    },
  };
}
