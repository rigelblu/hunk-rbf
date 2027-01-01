/**
 * Coordinates every in-session refresh of the currently mounted review.
 *
 * Watch changes, manual commands, editor return, extension trust grants, external extension
 * requests, and completed workspace writes converge on the same reloadable review descriptor. This hook derives and registers that
 * descriptor, connects watch notifications to refreshes, and exposes stable refresh callbacks to
 * App.
 *
 * The session's reload coordinator (`app/session/reloadCoordinator.ts`, driven by AppHost) retains
 * authority over reload serialization, input loading, extension replacement, and bootstrap updates. Requests from this controller use `resetApp: false` so refreshing content
 * preserves mounted UI state such as selection, filters, and pane geometry.
 */
import { useSessionActivity } from "../session/useSessionActivity";

import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { ReloadContext } from "../../core/bootstrap";
import type { CliInput } from "../../core/run/commandInputs";
import {
  deriveWorkspaceRefreshRequest,
  type CurrentReviewRefreshOptions,
  type CurrentReviewReloadOptions,
  type CurrentReviewViewOptions,
  type WorkspaceRefreshRequest,
} from "../currentReviewRefresh";
import { ReviewReloadHeldError } from "../reviewReloadHeld";
import type { LiveReviewStatus } from "./useLiveReviewStatus";
import { useWatchedInput, type WatchedInputRuntime } from "./useWatchedInput";

const watchDeferredForDraft = new Error("Watch refresh deferred until the note editor closes.");

export interface CurrentReviewRefreshController {
  canRefreshCurrentInput: boolean;
  /** Reload with caller-provided provenance while retaining the mounted App. */
  refreshCurrentInput: (options?: CurrentReviewRefreshOptions) => Promise<void>;
  /** Start a user-driven reload and report failures without leaking a rejected promise. */
  triggerRefreshCurrentInput: () => void;
  /** Reload because watch mode observed a source change; `false` when it had to wait. */
  refreshWatchedInput: () => Promise<boolean>;
}

/** Derive, register, and refresh the current mounted review descriptor. */
export function useCurrentReviewRefreshController({
  input,
  isInteractionActive,
  liveStatus,
  editingNote = false,
  isEditingNote = () => editingNote,
  onRegisterWorkspaceRefreshRequest,
  onReloadSession,
  onWatchReloadPending,
  reloadContext,
  sourceLabel,
  view,
  watchRuntime,
}: {
  input: CliInput;
  /** Whether the user is writing or answering something that new content would pull away. */
  isInteractionActive?: () => boolean;
  /** Shows how a live review is doing; without it a failed watch goes to the console. */
  liveStatus?: LiveReviewStatus;
  editingNote?: boolean;
  isEditingNote?: () => boolean;
  onRegisterWorkspaceRefreshRequest: (request: WorkspaceRefreshRequest) => () => void;
  onReloadSession: (nextInput: CliInput, options?: CurrentReviewReloadOptions) => Promise<unknown>;
  onWatchReloadPending?: () => void;
  reloadContext: ReloadContext;
  sourceLabel: string;
  view: CurrentReviewViewOptions;
  watchRuntime?: WatchedInputRuntime;
}): CurrentReviewRefreshController {
  const { activity } = useSessionActivity();
  const request = useMemo(
    () =>
      deriveWorkspaceRefreshRequest({
        input,
        sourceLabel,
        view,
      }),
    [
      input,
      sourceLabel,
      view.layoutMode,
      view.showAgentNotes,
      view.showHunkHeaders,
      view.showLineNumbers,
      view.showMenuBar,
      view.themeId,
      view.wrapLines,
    ],
  );
  const requestRef = useRef(request);
  requestRef.current = request;
  const reloadSessionRef = useRef(onReloadSession);
  reloadSessionRef.current = onReloadSession;
  const isEditingNoteRef = useRef(isEditingNote);
  isEditingNoteRef.current = isEditingNote;
  const liveStatusRef = useRef(liveStatus);
  liveStatusRef.current = liveStatus;
  const isInteractionActiveRef = useRef(isInteractionActive);
  isInteractionActiveRef.current = isInteractionActive;

  useLayoutEffect(() => {
    if (!request) return;
    return onRegisterWorkspaceRefreshRequest({
      ...request,
      canReplace: () =>
        !isEditingNoteRef.current() &&
        (!liveStatusRef.current || !isInteractionActiveRef.current?.()),
    });
  }, [onRegisterWorkspaceRefreshRequest, request]);

  const refreshCurrentInput = useCallback(
    async (options?: CurrentReviewRefreshOptions, beforeWatchCommit?: () => void) => {
      const currentRequest = requestRef.current;
      if (!currentRequest) return;

      await reloadSessionRef.current(currentRequest.nextInput, {
        ...options,
        ...(beforeWatchCommit ? { beforeWatchCommit } : {}),
        ...(liveStatusRef.current && { canReplace: () => !isInteractionActiveRef.current?.() }),
        resetApp: false,
        sourcePath: currentRequest.sourcePath,
      });
    },
    [],
  );

  const triggerRefreshCurrentInput = useCallback(() => {
    void refreshCurrentInput({ reason: "manual" }).catch((error) => {
      if (error instanceof ReviewReloadHeldError) liveStatusRef.current?.waiting();
      else if (liveStatusRef.current) liveStatusRef.current.failed(error);
      else console.error("Failed to reload the current diff.", error);
    });
  }, [refreshCurrentInput]);

  const pendingWatchRefresh = useRef(false);
  const refreshWatchedInput = useCallback(async () => {
    if (isEditingNoteRef.current()) {
      pendingWatchRefresh.current = true;
      liveStatusRef.current?.waiting();
      return false;
    }
    try {
      if (liveStatusRef.current && isInteractionActiveRef.current?.())
        throw new ReviewReloadHeldError();
      await refreshCurrentInput({ reason: "watch" }, () => {
        // Loading yields: a draft can open after the watcher starts but before it can publish.
        if (isEditingNoteRef.current()) {
          pendingWatchRefresh.current = true;
          throw watchDeferredForDraft;
        }
      });
      return true;
    } catch (error) {
      if (error !== watchDeferredForDraft && !(error instanceof ReviewReloadHeldError)) throw error;
      if (isEditingNoteRef.current()) pendingWatchRefresh.current = true;
      liveStatusRef.current?.waiting();
      return false;
    }
  }, [refreshCurrentInput]);

  // Keep the draft attached to the diff it was written against. Read the
  // latest working tree once when the reviewer saves or cancels the draft.
  useLayoutEffect(() => {
    if (activity.active && !editingNote && pendingWatchRefresh.current) {
      pendingWatchRefresh.current = false;
      void refreshWatchedInput().catch((error) => {
        if (liveStatusRef.current) liveStatusRef.current.failed(error);
        else console.error("Failed to auto-reload the current diff.", error);
      });
    }
  }, [activity, editingNote, refreshWatchedInput]);

  useWatchedInput({
    enabled: Boolean(activity.active && input.options.watch && request),
    input,
    onReloadPending: onWatchReloadPending,
    observer: liveStatus,
    refresh: refreshWatchedInput,
    reloadContext,
    runtime: watchRuntime,
  });

  return {
    canRefreshCurrentInput: request !== null,
    refreshCurrentInput,
    triggerRefreshCurrentInput,
    refreshWatchedInput,
  };
}
