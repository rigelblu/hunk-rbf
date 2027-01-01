/**
 * File → Switch repository keeps the current checkout mounted while a candidate opens behind it.
 *
 * This root owns the two component lifetimes and their real readiness/unmount acknowledgments.
 * The switch controller owns preparation and authority transfer; each HunkSessionHost retains its
 * review/history resources. Cancel and pre-commit failure return to that same mounted host.
 */
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { basename } from "node:path";
import {
  Component,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { RepositoryLaunchContext } from "../../core/run/repositorySelection";
import type {
  RepositorySelectionController,
  RepositorySelectionPlan,
} from "../../core/run/repositorySelection";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import { DialogActionRow } from "../components/chrome/ConfirmDialog";
import { fitText, wrapText } from "../lib/text";
import {
  HunkSessionHost,
  createRepositoryDiscoveryServices,
  type RepositoryHostControls,
} from "../session/HunkSessionHost";
import { SessionActivity } from "../session/sessionActivity";
import { SessionActivityProvider } from "../session/useSessionActivity";
import { resolveTheme } from "../themes";
import { RepositorySelector, repositoryPathLabel } from "./RepositorySelector";
import {
  RepositorySwitchController,
  type RepositorySwitchDependencies,
} from "./repositorySwitchController";
import type {
  StandaloneReviewSurfaceRoute,
  PreparedRepositoryTarget,
} from "../session/HunkSessionHost";

type HostProps = Parameters<typeof HunkSessionHost>[0];
interface RepositoryChooserMemory {
  folder: string;
  searchRevision: number;
  query: string;
  selectedKey?: string;
}
interface RepositorySurface {
  id: number;
  route: HostProps["initialRoute"];
  initialization: HostProps["initialization"];
  activity: SessionActivity;
  controls?: RepositoryHostControls;
  prepared?: PreparedRepositoryTarget;
  commitResume?: () => void;
  error?: Error;
  mounted: boolean;
  unmounted: Set<() => void>;
  ready: Promise<void>;
  reportReady(): void;
  reportError(error: Error): void;
  observeControls(controls: RepositoryHostControls | null): void;
}

/** Hold readiness and actual React unmount acknowledgment for one private checkout surface. */
function createRepositorySurface(
  id: number,
  route: HostProps["initialRoute"],
  initialization: HostProps["initialization"],
  activity = new SessionActivity(),
): RepositorySurface {
  let ready!: () => void, failed!: (error: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });
  void promise.catch(() => undefined);
  const surface: RepositorySurface = {
    id,
    route,
    initialization,
    activity,
    mounted: false,
    unmounted: new Set(),
    ready: promise,
    reportReady: ready,
    reportError(error) {
      surface.error = error;
      failed(error);
    },
    observeControls: (controls) => {
      surface.controls = controls ?? undefined;
    },
  };
  return surface;
}

/** Contain pending render failures so the current checkout's host never leaves the React tree. */
class RepositoryMountBoundary extends Component<
  { children: ReactNode; onError(error: Error): void },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: Error) {
    this.props.onError(error);
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** Acknowledge the actual retained/pending component lifetime independently of its visibility. */
function RepositorySurfaceHost({
  surface,
  active,
  hostProps,
  requestSwitch,
  onSurfaceError,
}: {
  surface: RepositorySurface;
  active: boolean;
  hostProps: HostProps;
  requestSwitch(): void;
  onSurfaceError(surface: RepositorySurface, error: Error): void;
}) {
  useLayoutEffect(() => {
    surface.mounted = true;
    return () => {
      surface.mounted = false;
      for (const done of Array.from(surface.unmounted)) done();
      surface.unmounted.clear();
    };
  }, [surface]);
  useLayoutEffect(() => {
    if (active) hostProps.onRepositoryControls?.(surface.controls ?? null);
    return () => {
      if (active) hostProps.onRepositoryControls?.(null);
    };
  }, [active, surface, hostProps.onRepositoryControls]);
  const content = (
    <SessionActivityProvider activity={surface.activity}>
      <HunkSessionHost
        {...hostProps}
        initialRoute={surface.route}
        initialization={surface.initialization}
        onRepositoryControls={surface.observeControls}
        onSwitchRepository={requestSwitch}
        onFirstFrameReady={surface.reportReady}
      />
    </SessionActivityProvider>
  );
  return (
    <box
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        height: "100%",
        zIndex: active ? 1 : 0,
      }}
    >
      {surface.prepared ? (
        <RepositoryMountBoundary
          onError={(error) => {
            onSurfaceError(surface, error);
          }}
        >
          {content}
        </RepositoryMountBoundary>
      ) : (
        content
      )}
    </box>
  );
}

/** Compose the same selected target under one renderer, without a second terminal or chdir. */
export function RepositorySessionHost({
  launch,
  onRegisterShutdown,
  prepareResume,
  switchDeps,
  ...hostProps
}: HostProps & {
  launch: RepositoryLaunchContext;
  prepareResume?: (route: StandaloneReviewSurfaceRoute) => {
    binding: NonNullable<StandaloneReviewSurfaceRoute["resume"]>;
    commit(): void;
  };
  onRegisterShutdown?: (shutdown: () => Promise<void>) => void;
  switchDeps?: Partial<
    Pick<RepositorySwitchDependencies, "createDiscovery" | "prepareTarget" | "validate">
  >;
}) {
  const [initial] = useState(() =>
    createRepositorySurface(1, hostProps.initialRoute, hostProps.initialization),
  );
  const [active, setActive] = useState(initial);
  const [pending, setPending] = useState<RepositorySurface>();
  const activeRef = useRef(initial),
    pendingRef = useRef<RepositorySurface | undefined>(undefined);
  const nextId = useRef(2);
  const selectionMemory = useRef<RepositoryChooserMemory | undefined>(undefined);
  const crash = useRef<Error | undefined>(undefined);
  const [controller] = useState(
    () =>
      new RepositorySwitchController(launch, {
        ...createRepositoryDiscoveryServices(launch.entrypoint),
        ...(switchDeps?.createDiscovery ? { createDiscovery: switchDeps.createDiscovery } : {}),
        ...(switchDeps?.prepareTarget ? { prepareTarget: switchDeps.prepareTarget } : {}),
        ...(switchDeps?.validate ? { validate: switchDeps.validate } : {}),
        activeHost: () =>
          activeRef.current.controls
            ? { controls: activeRef.current.controls, activity: activeRef.current.activity }
            : undefined,
        mountTarget: async (target, activity, signal) => {
          signal.throwIfAborted();
          const surface = createRepositorySurface(
            nextId.current++,
            target.route,
            target.initialization,
            activity,
          );
          if (surface.route.kind === "review" && prepareResume) {
            const prepared = prepareResume(surface.route);
            surface.route = { ...surface.route, resume: prepared.binding };
            surface.commitResume = prepared.commit;
          }
          surface.prepared = target;
          pendingRef.current = surface;
          setPending(surface);
          let abort!: () => void;
          try {
            await Promise.race([
              surface.ready,
              new Promise<void>((_resolve, reject) => {
                abort = () => reject(signal.reason);
                signal.addEventListener("abort", abort, { once: true });
                if (signal.aborted) abort();
              }),
            ]);
          } finally {
            signal.removeEventListener("abort", abort);
          }
        },
        assertTargetHealthy: () => {
          const surface = pendingRef.current;
          if (!surface || !surface.mounted)
            throw new Error("The prepared repository surface is no longer mounted.");
          if (surface.error) throw surface.error;
        },
        unmountTarget: async () => {
          const surface = pendingRef.current;
          if (!surface) return;
          pendingRef.current = undefined;
          const unmounted = surface.mounted
            ? new Promise<void>((resolve) => surface.unmounted.add(resolve))
            : Promise.resolve();
          setPending(undefined);
          await unmounted;
        },
        commitTarget: (target) => {
          const surface = pendingRef.current;
          if (!surface || surface.prepared !== target)
            throw new Error("The prepared repository surface is no longer mounted.");
          surface.commitResume?.();
          activeRef.current = surface;
          pendingRef.current = undefined;
          setActive(surface);
          setPending(undefined);
        },
      }),
  );
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const requestSwitch = () => {
    if (controller.getSnapshot().phase === "idle") selectionMemory.current = undefined;
    void controller.request();
  };
  useLayoutEffect(() => {
    const shutdown = async () => {
      const switching = controller.shutdown();
      const active = activeRef.current;
      // A history page that's still loading holds up both the drain and a switch in progress.
      // Closing the checkout aborts that page, so start all three and only then wait.
      const pausing =
        active.activity.getSnapshot() === "retired" ? Promise.resolve() : active.activity.quiesce();
      const settled = Promise.allSettled([switching, pausing, active.controls?.dispose()]);
      const failure = (await settled).find((result) => result.status === "rejected");
      await active.prepared?.dispose();
      // The boundary kept a crash of the shown checkout from the session. Report it as the session
      // would, once the terminal is back.
      if (crash.current) throw crash.current;
      if (failure?.status === "rejected") throw failure.reason;
    };
    onRegisterShutdown?.(shutdown);
  }, [controller, onRegisterShutdown]);
  useEffect(() => {
    const shutdown = () => {
      void controller.shutdown();
    };
    hostProps.externalQuitSignal.addEventListener("abort", shutdown, { once: true });
    return () => {
      hostProps.externalQuitSignal.removeEventListener("abort", shutdown);
    };
  }, [controller, hostProps.externalQuitSignal]);
  const surfaces = pending ? [active, pending] : [active];
  return (
    <box style={{ width: "100%", height: "100%", position: "relative" }}>
      {surfaces.map((surface) => (
        <RepositorySurfaceHost
          key={surface.id}
          surface={surface}
          active={surface === active}
          hostProps={hostProps}
          requestSwitch={requestSwitch}
          onSurfaceError={(failed, error) => {
            failed.reportError(error);
            if (failed === activeRef.current || controller.getSnapshot().committing) {
              crash.current ??= error;
              hostProps.onQuit(1);
            }
          }}
        />
      ))}
      {snapshot.phase !== "idle" ? (
        <RepositorySwitchOverlay
          key={snapshot.phase === "folder" ? "folder" : "switch"}
          controller={controller}
          selectionMemory={selectionMemory}
          controls={active.controls}
          onQuit={hostProps.onQuit}
        />
      ) : null}
    </box>
  );
}

/** Render the reviewed selector, folder escape and joined transition states. */
function RepositorySwitchOverlay({
  controller,
  controls,
  onQuit,
  selectionMemory,
}: {
  controller: RepositorySwitchController;
  selectionMemory: { current: RepositoryChooserMemory | undefined };
  controls?: RepositoryHostControls;
  onQuit: HostProps["onQuit"];
}) {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const { width } = useTerminalDimensions();
  const theme = controls?.theme() ?? resolveTheme(undefined, null);
  const currentName = basename(
    snapshot.currentRoot ?? controls?.repoRoot() ?? "current repository",
  );
  const targetName = snapshot.target?.label ?? "repository";
  const [folder, setFolder] = useState(snapshot.searchFolder ?? "");
  const cancel = () => {
    void controller.cancel();
  };
  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      key.preventDefault();
      key.stopPropagation();
      onQuit(130);
      return;
    }
    if (snapshot.phase === "choosing") return;
    if (snapshot.phase === "folder" && key.name !== "escape" && key.name !== "return") return;
    key.preventDefault();
    key.stopPropagation();
    if (snapshot.phase === "folder") {
      if (key.name === "escape") controller.backFromFolder();
      if (key.name === "return") void controller.changeFolder(folder);
    } else if (
      // Enter only dismisses a refusal. In the other phases it's the second press of the Enter that
      // opened the target, and must not cancel it.
      (key.name === "escape" || (key.name === "return" && snapshot.phase === "blocked")) &&
      !snapshot.committing
    )
      cancel();
    else if (key.ctrl && key.name === "r" && snapshot.phase === "failed") controller.retry();
    else if (key.name === "f2" && snapshot.phase === "failed") void controller.openFolder();
  });
  if (snapshot.phase === "choosing" && snapshot.discovery) {
    const discovery = snapshot.discovery;
    const port: RepositorySelectionController = {
      subscribe: discovery.subscribe,
      getSnapshot: discovery.getSnapshot,
      start: () => discovery.start(),
      dispose: () => discovery.dispose(),
      open: (target) => controller.select(target),
      cancel: () => controller.cancel(),
    };
    const plan: RepositorySelectionPlan = {
      kind: "repository-selection",
      input: { kind: "vcs", staged: false, options: {} },
      command: controls?.kind() === "history" ? "log" : "diff",
      cwd: snapshot.searchFolder!,
    };
    return (
      <box
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: "100%",
          height: "100%",
          zIndex: 100,
        }}
      >
        <RepositorySelector
          key={`${snapshot.searchFolder}:${snapshot.searchRevision}`}
          controller={port}
          plan={plan}
          theme={theme}
          initialSelectionState={
            selectionMemory.current?.folder === snapshot.searchFolder &&
            selectionMemory.current?.searchRevision === snapshot.searchRevision
              ? selectionMemory.current
              : undefined
          }
          onSelectionStateChange={(state) => {
            selectionMemory.current = {
              folder: snapshot.searchFolder!,
              searchRevision: snapshot.searchRevision,
              ...state,
            };
          }}
          switching={{
            currentName,
            currentProvider: controls?.providerName(),
            currentRoot: snapshot.currentRoot!,
            onChangeFolder: () => {
              void controller.openFolder();
            },
          }}
        />
      </box>
    );
  }
  const body =
    snapshot.phase === "folder"
      ? undefined
      : snapshot.phase === "finishing"
        ? "Finishing current work…"
        : snapshot.phase === "cancelling"
          ? "Cancelling switch…"
          : snapshot.phase === "opening"
            ? `Opening ${targetName}…`
            : (snapshot.reason ?? "Could not switch repositories.");
  const actions =
    snapshot.phase === "folder"
      ? [
          {
            keyLabel: "Enter",
            label: "Search",
            run: () => {
              void controller.changeFolder(folder);
            },
          },
          {
            keyLabel: "Esc",
            label: "Back to repository list",
            run: () => controller.backFromFolder(),
          },
        ]
      : [
          ...(snapshot.phase === "failed" && snapshot.searchFolder
            ? [
                { keyLabel: "Ctrl+R", label: "Retry", run: () => controller.retry() },
                { keyLabel: "F2", label: "Change folder", run: () => controller.openFolder() },
              ]
            : []),
          ...(!snapshot.committing && snapshot.phase !== "cancelling"
            ? [{ keyLabel: "Esc", label: `Back to ${currentName}`, run: cancel }]
            : []),
        ];
  return (
    <box
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        height: "100%",
        zIndex: 100,
        backgroundColor: theme.background,
        flexDirection: "column",
      }}
    >
      <box
        border
        borderStyle="single"
        borderColor={theme.border}
        style={{
          flexGrow: 1,
          width: "100%",
          flexDirection: "column",
          paddingLeft: 1,
          paddingRight: 1,
        }}
      >
        <text fg={theme.text}>
          {snapshot.phase === "folder" ? "Change search folder" : "Switch repository…"}
        </text>
        <text fg={theme.muted}>
          {fitText(
            sanitizeTerminalLine(
              `Current: ${currentName}${controls ? " · " + controls.providerName() : ""}`,
            ),
            width - 4,
          )}
        </text>
        <text fg={theme.muted}>
          {repositoryPathLabel(
            snapshot.target && snapshot.phase !== "folder" ? "Target" : "Search in",
            snapshot.target && snapshot.phase !== "folder"
              ? snapshot.target.canonicalPath
              : (snapshot.searchFolder ?? ""),
            width - 4,
          )}
        </text>
        <text> </text>
        {snapshot.phase === "folder" ? (
          <>
            <box style={{ flexDirection: "row", height: 1 }}>
              <text fg={theme.muted}>Folder: </text>
              <input
                width={Math.max(1, width - 12)}
                focused
                value={folder}
                onInput={setFolder}
                style={{
                  textColor: theme.text,
                  backgroundColor: theme.background,
                  focusedTextColor: theme.text,
                  focusedBackgroundColor: theme.background,
                }}
              />
            </box>
            <text> </text>
            <text fg={theme.text}>
              {fitText(snapshot.folderError ?? "Type or paste a directory path.", width - 4)}
            </text>
          </>
        ) : (
          wrapText(sanitizeTerminalLine(body ?? ""), Math.max(1, width - 4)).map((row, index) => (
            <text key={index} fg={theme.text}>
              {row}
            </text>
          ))
        )}
      </box>
      <box style={{ height: 1 }}>
        <DialogActionRow actions={actions} theme={theme} compact primaryMouseOnly />
      </box>
    </box>
  );
}
