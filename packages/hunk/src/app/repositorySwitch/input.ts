/** Build fresh repository inputs from launch authority without carrying old review content. */
import type { AppBootstrap } from "../../core/bootstrap";
import type {
  CliInput,
  CommonOptions,
  HistoryCommandInput,
  ParsedCliInput,
} from "../../core/run/commandInputs";
import { anchorRepositorySelectionInput } from "../repositoryDiscovery/startup";

import type { RepositoryLaunchContext } from "../../core/run/repositorySelection";
export type { RepositoryLaunchContext } from "../../core/run/repositorySelection";

/** Capture raw flags before target configuration can turn defaults into apparent CLI choices. */
export function captureRepositoryLaunch(
  input: ParsedCliInput,
  invocationCwd: string,
  entrypoint: string | URL,
): RepositoryLaunchContext | undefined {
  if (input.kind !== "history" && input.kind !== "vcs" && input.kind !== "show") return;
  const anchored = anchorRepositorySelectionInput(input, invocationCwd);
  const options: CommonOptions =
    anchored.kind === "history"
      ? {
          vcs: anchored.vcs,
          theme: anchored.theme,
          extensions: anchored.extensionsEnabled === false ? false : undefined,
          extensionPaths: anchored.extensionPaths,
          extensionSelectionOverrides: anchored.extensionSelectionOverrides,
        }
      : { ...anchored.options };
  if (options.vcs && options.vcs !== "git" && options.vcs !== "jj") return;
  // These inputs describe the old checkout's content, not authority to replay in another checkout.
  delete options.agentContext;
  delete options.pager;
  delete options.excludeUntracked;
  delete options.historyRevset;
  options.experimental = options.experimental === true;
  return {
    invocationCwd,
    entrypoint,
    options,
    history:
      input.kind === "history"
        ? { color: input.color, format: input.format, ascii: input.ascii }
        : { color: "auto", format: "compact", ascii: false },
  };
}

/** Preserve an explicit live F10 choice separately from configured history defaults. */
export function repositorySwitchOptions(
  context: RepositoryLaunchContext,
  historyAutoRefreshOverride?: boolean,
): CommonOptions {
  return {
    ...context.options,
    ...(historyAutoRefreshOverride === undefined
      ? {}
      : { historyAutoRefresh: historyAutoRefreshOverride }),
  };
}

/** Open fresh uncommitted content; revisions, ranges, staging and pathspecs are deliberately absent. */
export function repositorySwitchReviewInput(context: RepositoryLaunchContext): CliInput {
  return { kind: "vcs", staged: false, options: { ...context.options } };
}

/** Open the target's default history query without carrying the old checkout's traversal filters. */
export function repositorySwitchHistoryInput(
  context: RepositoryLaunchContext,
): HistoryCommandInput {
  return {
    kind: "history",
    ...context.history,
    static: false,
    ...(context.options.vcs ? { vcs: context.options.vcs } : {}),
    ...(context.options.theme ? { theme: context.options.theme } : {}),
    extensionsEnabled: context.options.extensions !== false,
    extensionPaths: [...(context.options.extensionPaths ?? [])],
    extensionSelectionOverrides: context.options.extensionSelectionOverrides,
  };
}

/**
 * Keep experimental, extension and explicit theme choices when switching after resume.
 * The saved input mixes other typed flags with configuration, so a restart drops both
 * for the next repository.
 */
export function captureResumedRepositoryLaunch(
  { input, reloadContext, cliThemeOverride }: AppBootstrap,
  entrypoint: string | URL,
) {
  const { experimental, extensions, extensionPaths, extensionSelectionOverrides } = input.options;
  return captureRepositoryLaunch(
    {
      ...input,
      options: {
        experimental,
        extensions,
        extensionPaths,
        extensionSelectionOverrides,
        ...(cliThemeOverride ? { theme: cliThemeOverride } : {}),
      },
    },
    reloadContext.cwd,
    entrypoint,
  );
}
