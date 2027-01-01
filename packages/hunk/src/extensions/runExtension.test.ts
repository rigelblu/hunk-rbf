import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import type { ExtensionPaneProps, ExtensionSidebarViewProps } from "../extension-api/types";
import { resolveExtensionPanes } from "./apply";
import { HunkExtensionUserError } from "../extension-api";
import { runExtensionFactory, toInternalVcsAdapter } from "./runExtension";
import {
  createEmptyExtensionRegistry,
  HUNK_EXTENSION_API_VERSION,
  HUNK_RBF_EXTENSION_API_VERSION,
  type ExtensionLoadIssue,
} from "./types";

/** Build the metadata one bundled-style extension would load under. */
function bundledMetadata(id: string) {
  return { id, sourcePath: `hunk:bundled/${id}`, origin: "bundled" as const };
}

describe("runExtensionFactory", () => {
  test("advertises history expression input through the current extension API", () => {
    expect(HUNK_RBF_EXTENSION_API_VERSION).toBe(45);
  });

  test("exposes upstream and RBF versions to the same factory", () => {
    const versions: number[] = [];
    runExtensionFactory({
      metadata: bundledMetadata("versions"),
      registry: createEmptyExtensionRegistry(),
      issues: [],
      factory: (hunk) => {
        versions.push(hunk.apiVersion, hunk.rbfApiVersion);
      },
    });
    expect(versions).toEqual([HUNK_EXTENSION_API_VERSION, HUNK_RBF_EXTENSION_API_VERSION]);
  });

  test("advertises transient presentation scopes through extension API v30", () => {
    expect(HUNK_EXTENSION_API_VERSION).toBeGreaterThanOrEqual(30);
  });

  test("advertises workspace status through extension API v31", () => {
    expect(HUNK_EXTENSION_API_VERSION).toBeGreaterThanOrEqual(31);
  });

  test("advertises the selection layout through extension API v32", () => {
    expect(HUNK_EXTENSION_API_VERSION).toBeGreaterThanOrEqual(32);
  });

  test("advertises file-view byte reads through extension API v33", () => {
    expect(HUNK_EXTENSION_API_VERSION).toBe(33);
  });

  test("applies a synchronous factory before returning, with nothing to await", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    let apiVersion: number | undefined;

    // The bundled tier depends on this: adapter resolution is synchronous, so a
    // static factory has to be fully applied by the time this call returns.
    const pending = runExtensionFactory({
      metadata: bundledMetadata("demo"),
      registry,
      issues,
      factory: (hunk) => {
        apiVersion = hunk.apiVersion;
        hunk.registerFileLanguage(".demo", "demo");
      },
    });

    expect(pending).toBeUndefined();
    expect(apiVersion).toBe(HUNK_EXTENSION_API_VERSION);
    expect(issues).toEqual([]);
    expect(registry.extensions.map((extension) => extension.id)).toEqual(["demo"]);
    expect(registry.fileLanguages.map((entry) => entry.matcher)).toEqual([
      { kind: "extension", value: "demo" },
    ]);
  });

  test("rolls a throwing synchronous factory back before returning", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];

    const pending = runExtensionFactory({
      metadata: bundledMetadata("broken"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerFileLanguage(".broken", "broken");
        throw new Error("boom");
      },
    });

    expect(pending).toBeUndefined();
    expect(registry.fileLanguages).toEqual([]);
    expect(registry.extensions).toEqual([]);
    expect(issues).toEqual([
      {
        extensionId: "broken",
        path: "hunk:bundled/broken",
        origin: "bundled",
        message: "boom",
      },
    ]);
  });

  test("hands back a promise for an async factory and isolates its rejection", async () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];

    const pending = runExtensionFactory({
      metadata: { id: "async", sourcePath: "/ext/async.ts", origin: "global" },
      registry,
      issues,
      factory: async (hunk) => {
        hunk.registerFileLanguage(".async", "async");
        await Promise.resolve();
        throw new Error("late failure");
      },
    });

    expect(pending).toBeInstanceOf(Promise);
    await pending;
    expect(registry.fileLanguages).toEqual([]);
    expect(issues.map((issue) => issue.message)).toEqual(["late failure"]);
  });

  test("isolates a factory result whose then getter throws", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];

    const pending = runExtensionFactory({
      metadata: bundledMetadata("hostile-thenable"),
      registry,
      issues,
      factory: () =>
        Object.defineProperty({}, ["th", "en"].join(""), {
          get() {
            throw new Error("then exploded");
          },
        }) as Promise<void>,
    });

    expect(pending).toBeUndefined();
    expect(registry.extensions).toEqual([]);
    expect(issues.map((issue) => issue.message)).toEqual(["then exploded"]);
  });

  test("seals the API so a deferred callback cannot register later", async () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    let escaped:
      | { registerFileLanguage: (extension: string, language: string) => void }
      | undefined;

    runExtensionFactory({
      metadata: bundledMetadata("escapee"),
      registry,
      issues,
      factory: (hunk) => {
        escaped = hunk;
      },
    });

    expect(() => escaped?.registerFileLanguage(".late", "late")).toThrow(
      "escapee: hunk.registerFileLanguage() can only be called while the extension is loading.",
    );
    expect(registry.fileLanguages).toEqual([]);
  });
});

describe("registerPane", () => {
  test("accepts activation callbacks and rejects invalid values", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    const onActivate = () => {};
    runExtensionFactory({
      metadata: bundledMetadata("activation"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerPane({ id: "valid", onActivate, component: () => null });
        expect(() =>
          hunk.registerPane({
            id: "invalid",
            onActivate: "activate" as unknown as () => void,
            component: () => null,
          }),
        ).toThrow("registerPane onActivate must be a function.");
      },
    });

    expect(issues).toEqual([]);
    expect(registry.panes[0]?.pane.onActivate).toBe(onActivate);
  });

  test("collects every placement with normalized width or height", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    runExtensionFactory({
      metadata: bundledMetadata("panes"),
      registry,
      issues,
      factory: (hunk) => {
        const size = { preferred: 3, min: 2, max: 4, fraction: 0.25 };
        for (const placement of ["left", "right"] as const) {
          hunk.registerPane({ id: placement, placement, width: size, component: () => null });
        }
        for (const placement of ["top", "bottom"] as const) {
          hunk.registerPane({ id: placement, placement, height: size, component: () => null });
        }
      },
    });
    expect(issues).toEqual([]);
    expect(
      registry.panes.map(({ pane }) => [
        pane.id,
        pane.placement,
        pane.placement === "left" || pane.placement === "right" ? pane.width : pane.height,
      ]),
    ).toEqual([
      ["left", "left", { preferred: 3, min: 2, max: 4, fraction: 0.25 }],
      ["right", "right", { preferred: 3, min: 2, max: 4, fraction: 0.25 }],
      ["top", "top", { preferred: 3, min: 2, max: 4, fraction: 0.25 }],
      ["bottom", "bottom", { preferred: 3, min: 2, max: 4, fraction: 0.25 }],
    ]);
  });

  test("uses placement-aware defaults for width and height", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    runExtensionFactory({
      metadata: bundledMetadata("pane-defaults"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerPane({ id: "side", placement: "right", component: () => null });
        hunk.registerPane({ id: "vertical", placement: "bottom", component: () => null });
      },
    });

    expect(issues).toEqual([]);
    expect(registry.panes[0]?.pane.width).toEqual({
      preferred: 34,
      min: 22,
      max: Number.MAX_SAFE_INTEGER,
    });
    expect(registry.panes[1]?.pane.height).toEqual({
      preferred: 8,
      min: 3,
      max: Number.MAX_SAFE_INTEGER,
    });
  });

  test("validates opt-ins, replacement keys, and synchronous availability callbacks", () => {
    for (const pane of [
      { id: "paint", currentLine: "yes", component: () => null },
      { id: "replacement", replaces: "", component: () => null },
      { id: "self", replaces: "bad-pane:self", component: () => null },
      { id: "availability", available: true, component: () => null },
      { id: "preferred-size", preferredSize: 3, component: () => null },
      { id: "resizable", resizable: "yes", component: () => null },
    ]) {
      const registry = createEmptyExtensionRegistry();
      const issues: ExtensionLoadIssue[] = [];
      runExtensionFactory({
        metadata: bundledMetadata("bad-pane"),
        registry,
        issues,
        factory: (hunk) => hunk.registerPane(pane as never),
      });
      expect(registry.panes).toEqual([]);
      expect(issues).toHaveLength(1);
    }
  });

  test("rejects invalid placements, dimensions, and bounds", () => {
    const invalidPanes = [
      { id: "", component: () => null },
      { id: "component", component: null },
      { id: "placement", placement: "center", component: () => null },
      { id: "zero", width: { preferred: 0 }, component: () => null },
      { id: "fractional-preferred", width: { preferred: 1.5 }, component: () => null },
      { id: "infinite", width: { preferred: Number.POSITIVE_INFINITY }, component: () => null },
      { id: "zero-fraction", width: { preferred: 3, fraction: 0 }, component: () => null },
      { id: "negative-fraction", width: { preferred: 3, fraction: -0.1 }, component: () => null },
      { id: "large-fraction", width: { preferred: 3, fraction: 1.01 }, component: () => null },
      { id: "nan-fraction", width: { preferred: 3, fraction: Number.NaN }, component: () => null },
      {
        id: "infinite-fraction",
        width: { preferred: 3, fraction: Number.POSITIVE_INFINITY },
        component: () => null,
      },
      { id: "string-fraction", width: { preferred: 3, fraction: "0.2" }, component: () => null },
      { id: "boolean-fraction", width: { preferred: 3, fraction: true }, component: () => null },
      { id: "null-fraction", width: { preferred: 3, fraction: null }, component: () => null },
      {
        id: "unsafe",
        width: { preferred: Number.MAX_SAFE_INTEGER + 1 },
        component: () => null,
      },
      { id: "bounds", width: { preferred: 3, min: 4 }, component: () => null },
      { id: "maximum", width: { preferred: 4, max: 3 }, component: () => null },
      { id: "side-height", placement: "right", height: { preferred: 4 }, component: () => null },
      { id: "top-width", placement: "top", width: { preferred: 4 }, component: () => null },
    ];

    for (const pane of invalidPanes) {
      const registry = createEmptyExtensionRegistry();
      const issues: ExtensionLoadIssue[] = [];
      runExtensionFactory({
        metadata: bundledMetadata("bad-pane"),
        registry,
        issues,
        factory: (hunk) => hunk.registerPane(pane as never),
      });
      expect(registry.panes).toEqual([]);
      expect(issues).toHaveLength(1);
    }
  });

  test("rolls pane registrations back when their factory later throws", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    runExtensionFactory({
      metadata: bundledMetadata("half-pane"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerPane({ id: "tree", component: () => null });
        throw new Error("after registering");
      },
    });

    expect(registry.panes).toEqual([]);
    expect(issues.map((issue) => issue.extensionId)).toEqual(["half-pane"]);
  });
});

describe("configureSession", () => {
  test("records transient view preferences under the owning extension", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];

    runExtensionFactory({
      metadata: bundledMetadata("trainer"),
      registry,
      issues,
      factory: (hunk) => hunk.configureSession({ viewPreferences: "transient" }),
    });

    expect(issues).toEqual([]);
    expect(registry.sessionOptions).toEqual([
      { extensionId: "trainer", options: { viewPreferences: "transient" } },
    ]);
  });

  test("rejects unknown policy values and rolls back earlier requests", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];

    runExtensionFactory({
      metadata: bundledMetadata("broken-trainer"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.configureSession({ viewPreferences: "transient" });
        hunk.configureSession({ viewPreferences: "forever" } as never);
      },
    });

    expect(registry.sessionOptions).toEqual([]);
    expect(issues[0]?.message).toContain('"default" or "transient"');
  });
});

describe("registerSidebarView", () => {
  test("collects a valid view tagged with the owning extension", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    const component = () => null;

    runExtensionFactory({
      metadata: bundledMetadata("side"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerSidebarView({ id: "tree", component });
      },
    });

    expect(issues).toEqual([]);
    expect(registry.panes).toEqual([
      {
        extensionId: "side",
        pane: {
          id: "tree",
          placement: "left",
          width: { preferred: 34, min: 22, max: Number.MAX_SAFE_INTEGER },
          component: expect.any(Function),
        },
      },
    ]);
  });

  test("adapts a legacy view to pane props with a mutable copy of the files", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    const received: ExtensionSidebarViewProps[] = [];

    runExtensionFactory({
      metadata: bundledMetadata("legacy"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerSidebarView({
          id: "tree",
          component: (props) => {
            received.push(props);
            props.files.reverse();
            return "legacy";
          },
        });
      },
    });

    const files = Object.freeze([
      { id: "a", path: "a.ts" },
      { id: "b", path: "b.ts" },
    ]) as unknown as ExtensionPaneProps["files"];
    const paneProps = {
      review: null,
      reviewGeneration: "generation",
      files,
      selectedFileId: "a",
      selectedHunkIndex: 0,
      placement: "left",
      width: 30,
      height: 10,
      theme: {},
      keybindings: {},
      actions: {},
      currentLine: null,
    } as unknown as ExtensionPaneProps;

    expect(registry.panes[0]?.pane.component(paneProps)).toBe("legacy");
    expect(received).toHaveLength(1);
    expect(received[0]?.files.map((file) => file.id)).toEqual(["b", "a"]);
    expect(files.map((file) => file.id)).toEqual(["a", "b"]);
    expect(received[0]).toEqual({
      files: expect.any(Array),
      selectedFileId: "a",
      selectedHunkIndex: 0,
      width: 30,
      theme: paneProps.theme,
      keybindings: paneProps.keybindings,
      actions: paneProps.actions,
    });
  });

  test("rejects a view without a component function and rolls the factory back", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];

    runExtensionFactory({
      metadata: bundledMetadata("broken-side"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerSidebarView({ id: "tree" } as never);
      },
    });

    expect(registry.panes).toEqual([]);
    expect(issues.map((issue) => issue.extensionId)).toEqual(["broken-side"]);
    expect(issues[0]?.message).toContain("component function");
  });

  test("rolls a registered view back when the factory later throws", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];

    runExtensionFactory({
      metadata: bundledMetadata("half-side"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerSidebarView({ id: "tree", component: () => null });
        throw new Error("after registering");
      },
    });

    // A failed factory is not loaded, so its sidebar must not win the session.
    expect(registry.panes).toEqual([]);
    expect(issues.map((issue) => issue.extensionId)).toEqual(["half-side"]);
  });

  test("collides with registerPane through one identity path and keeps the first", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    const first = () => "first";
    const duplicate = () => "duplicate";

    runExtensionFactory({
      metadata: bundledMetadata("mixed"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerSidebarView({ id: "tree", component: first });
        hunk.registerPane({ id: "tree", component: duplicate });
      },
    });

    const resolved = resolveExtensionPanes(registry);
    expect(issues).toEqual([]);
    expect(resolved.panes).toHaveLength(1);
    expect(resolved.panes[0]?.pane.component({ files: [] } as never)).toBe("first");
    expect(resolved.issues).toEqual([
      {
        extensionId: "mixed",
        message: 'Skipped duplicate pane "mixed:tree" from extension mixed',
      },
    ]);
  });
});

describe("registerFileView", () => {
  test("collects a layout callback that may return bounded custom row components", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    const component = () => null;
    const layout = () => ({
      rows: [
        {
          id: "custom",
          spans: [{ text: "fallback" }],
          component: { height: 2, render: component },
        },
      ],
      hunkRows: [],
    });

    runExtensionFactory({
      metadata: bundledMetadata("presentation"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerFileView({
          id: "plain",
          title: "Plain",
          matches: () => true,
          layout,
        });
      },
    });

    expect(issues).toEqual([]);
    expect(registry.fileViews).toHaveLength(1);
    expect(registry.fileViews[0]?.extensionId).toBe("presentation");
    expect(registry.fileViews[0]?.view.layout).toBe(layout);
  });

  test("rejects a file view without a layout function", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];

    runExtensionFactory({
      metadata: bundledMetadata("broken-presentation"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerFileView({ id: "plain", title: "Plain", matches: () => true } as never);
      },
    });

    expect(registry.fileViews).toEqual([]);
    expect(issues[0]?.message).toContain("layout() function");
  });

  test("keeps an interactive mode optional but refuses one that could never be entered", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    const mode = { onKey: () => "handled" as const };

    runExtensionFactory({
      metadata: bundledMetadata("interactive"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerFileView({
          id: "keyed",
          title: "Keyed",
          matches: () => true,
          layout: () => null,
          mode,
        });
      },
    });

    expect(issues).toEqual([]);
    expect(registry.fileViews[0]?.view.mode).toBe(mode);

    const brokenRegistry = createEmptyExtensionRegistry();
    const brokenIssues: ExtensionLoadIssue[] = [];
    runExtensionFactory({
      metadata: bundledMetadata("broken-mode"),
      registry: brokenRegistry,
      issues: brokenIssues,
      factory: (hunk) => {
        hunk.registerFileView({
          id: "keyed",
          title: "Keyed",
          matches: () => true,
          layout: () => null,
          mode: {} as never,
        });
      },
    });

    expect(brokenRegistry.fileViews).toEqual([]);
    expect(brokenIssues[0]?.message).toContain("onKey() function");
  });
});

describe("registerLineHighlighter", () => {
  test("collects a valid highlighter under its owning extension", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    const highlighter = { id: "matches", highlight: () => null };

    runExtensionFactory({
      metadata: bundledMetadata("search"),
      registry,
      issues,
      factory: (hunk) => hunk.registerLineHighlighter(highlighter),
    });

    expect(issues).toEqual([]);
    expect(registry.lineHighlighters).toEqual([{ extensionId: "search", highlighter }]);
  });

  test("rejects a highlighter without an id or a highlight() function", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];

    runExtensionFactory({
      metadata: bundledMetadata("broken-search"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerLineHighlighter({ id: "no-callback" } as never);
      },
    });

    expect(registry.lineHighlighters).toEqual([]);
    expect(issues[0]?.message).toContain("highlight() function");

    const namelessRegistry = createEmptyExtensionRegistry();
    const namelessIssues: ExtensionLoadIssue[] = [];
    runExtensionFactory({
      metadata: bundledMetadata("nameless-search"),
      registry: namelessRegistry,
      issues: namelessIssues,
      factory: (hunk) => {
        hunk.registerLineHighlighter({ id: " ", highlight: () => null });
      },
    });

    expect(namelessRegistry.lineHighlighters).toEqual([]);
    expect(namelessIssues[0]?.message).toContain("non-empty id");
  });
});

describe("registerKeyboardMode", () => {
  test("collects a valid mode under its owning extension", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    const mode = { id: "normal", title: "Vim normal", onKey: () => "handled" as const };

    runExtensionFactory({
      metadata: bundledMetadata("vim"),
      registry,
      issues,
      factory: (hunk) => hunk.registerKeyboardMode(mode),
    });

    expect(issues).toEqual([]);
    expect(registry.keyboardModes).toEqual([{ extensionId: "vim", mode }]);
  });

  test("validates the complete synchronous callback shape", () => {
    const cases = [
      [{ title: "Missing id", onKey: () => "handled" }, "non-empty id"],
      [{ id: "normal", onKey: () => "handled" }, "non-empty title"],
      [{ id: "normal", title: "Normal" }, "onKey() function"],
      [
        { id: "normal", title: "Normal", onKey: () => "handled", onEnter: true },
        "onEnter must be a function",
      ],
      [
        { id: "normal", title: "Normal", onKey: () => "handled", onExit: true },
        "onExit must be a function",
      ],
    ] as const;

    for (const [candidate, expected] of cases) {
      const registry = createEmptyExtensionRegistry();
      const issues: ExtensionLoadIssue[] = [];
      runExtensionFactory({
        metadata: bundledMetadata("broken-mode"),
        registry,
        issues,
        factory: (hunk) => hunk.registerKeyboardMode(candidate as never),
      });
      expect(registry.keyboardModes).toEqual([]);
      expect(issues[0]?.message).toContain(expected);
    }
  });

  test("rolls a registered mode back when its factory later throws", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    runExtensionFactory({
      metadata: bundledMetadata("half-mode"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerKeyboardMode({ id: "normal", title: "Normal", onKey: () => "pass" });
        throw new Error("after mode");
      },
    });

    expect(registry.keyboardModes).toEqual([]);
    expect(issues[0]?.message).toBe("after mode");
  });
});

describe("hunk.events", () => {
  test("registers a bus listener under its owning extension", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    const handler = () => {};

    runExtensionFactory({
      metadata: bundledMetadata("summary"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.events.on("summary:ready", handler);
      },
    });

    expect(issues).toEqual([]);
    expect(registry.customEventHandlers).toEqual([
      { extensionId: "summary", event: "summary:ready", handler },
    ]);
  });

  test("rolls bus registrations and queued factory events back with a failing factory", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];

    runExtensionFactory({
      metadata: bundledMetadata("broken-events"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.events.on("broken:ready", () => {});
        hunk.events.emit("broken:ready", {});
        throw new Error("boom");
      },
    });

    expect(registry.customEventHandlers).toEqual([]);
    expect(registry.pendingCustomEvents).toEqual([]);
  });
});

describe("registerCommand", () => {
  test("collects a valid command tagged with the owning extension", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    const handler = () => {};

    runExtensionFactory({
      metadata: bundledMetadata("cmd"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerCommand({ id: "toggle", title: "Toggle", key: "ctrl+y" }, handler);
        hunk.registerCommand({ id: "unbound", title: "Unbound" }, handler);
      },
    });

    expect(issues).toEqual([]);
    expect(registry.commands).toEqual([
      { extensionId: "cmd", command: { id: "toggle", title: "Toggle", key: "ctrl+y" }, handler },
      { extensionId: "cmd", command: { id: "unbound", title: "Unbound" }, handler },
    ]);
  });

  test("rejects an unparsable key chord and rolls the factory back", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];

    runExtensionFactory({
      metadata: bundledMetadata("bad-key"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerCommand({ id: "toggle", title: "Toggle", key: "ctlr+y" }, () => {});
      },
    });

    // A typo'd chord fails the author loudly at registration instead of
    // registering a binding that silently never fires.
    expect(registry.commands).toEqual([]);
    expect(issues[0]?.message).toContain('Unknown modifier "ctlr"');
  });

  test("accepts a list of chords and rejects the list if any chord is bad", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    const handler = () => {};

    runExtensionFactory({
      metadata: bundledMetadata("multi"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerCommand({ id: "toggle", title: "Toggle", key: ["ctrl+y", "f9"] }, handler);
      },
    });

    expect(issues).toEqual([]);
    expect(registry.commands[0]?.command.key).toEqual(["ctrl+y", "f9"]);

    const badRegistry = createEmptyExtensionRegistry();
    const badIssues: ExtensionLoadIssue[] = [];
    runExtensionFactory({
      metadata: bundledMetadata("multi-bad"),
      registry: badRegistry,
      issues: badIssues,
      factory: (hunk) => {
        // One bad chord in the list is a bad registration, not a partial one.
        hunk.registerCommand({ id: "toggle", title: "Toggle", key: ["ctrl+y", "f13"] }, handler);
      },
    });

    expect(badRegistry.commands).toEqual([]);
    expect(badIssues[0]?.message).toContain('Unknown key "f13"');

    const emptyRegistry = createEmptyExtensionRegistry();
    const emptyIssues: ExtensionLoadIssue[] = [];
    runExtensionFactory({
      metadata: bundledMetadata("multi-empty"),
      registry: emptyRegistry,
      issues: emptyIssues,
      factory: (hunk) => {
        hunk.registerCommand({ id: "toggle", title: "Toggle", key: [] }, handler);
      },
    });

    expect(emptyRegistry.commands).toEqual([]);
    expect(emptyIssues[0]?.message).toContain("non-empty chord string or array");
  });

  test("rejects a command without a handler function", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];

    runExtensionFactory({
      metadata: bundledMetadata("no-handler"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerCommand({ id: "toggle", title: "Toggle" }, undefined as never);
      },
    });

    expect(registry.commands).toEqual([]);
    expect(issues[0]?.message).toContain("handler function");
  });
});

describe("toInternalVcsAdapter mutations", () => {
  const base = { id: "demo", name: "Demo", detect: () => null };

  test("leaves an adapter without mutations as it is", () => {
    expect(toInternalVcsAdapter(base).mutations).toBeUndefined();
  });

  test("rejects a capability that lacks one of its four functions", () => {
    const partial = {
      availability: async () => ({}),
      prepare: async () => ({}),
      apply: async () => ({}),
    };
    expect(() => toInternalVcsAdapter({ ...base, mutations: partial as never })).toThrow(
      "registerVcsAdapter mutations must provide availability(), prepare(), apply() and dispose() functions.",
    );
  });

  test("calls the provider with its own receiver and passes its answers through", async () => {
    const calls: string[] = [];
    const provider = {
      label: "provider",
      async availability(this: { label: string }) {
        calls.push(`availability:${this.label}`);
        return { kind: "unsupported" as const, reason: "too old" };
      },
      async prepare(this: { label: string }) {
        calls.push(`prepare:${this.label}`);
        return { kind: "cancelled" as const };
      },
      async apply(this: { label: string }) {
        calls.push(`apply:${this.label}`);
        return { kind: "not-run" as const, reason: "stale-handle" as const };
      },
      dispose(this: { label: string }, handleId: string) {
        calls.push(`dispose:${this.label}:${handleId}`);
      },
    };
    const mutations = toInternalVcsAdapter({ ...base, mutations: provider }).mutations!;
    const context = { cwd: "/repo" };
    const execution = { signal: new AbortController().signal, run: async () => ({}) as never };

    expect(await mutations.availability(context)).toEqual({
      kind: "unsupported",
      reason: "too old",
    });
    expect(
      await mutations.prepare({ kind: "split", source: { revisionId: "a" } }, context),
    ).toEqual({
      kind: "cancelled",
    });
    expect(await mutations.apply("h1", execution, context)).toEqual({
      kind: "not-run",
      reason: "stale-handle",
    });
    await mutations.dispose("h1");
    expect(calls).toEqual([
      "availability:provider",
      "prepare:provider",
      "apply:provider",
      "dispose:provider:h1",
    ]);
  });

  test("turns a provider failure into a rejected call", async () => {
    const mutations = toInternalVcsAdapter({
      ...base,
      mutations: {
        availability: async () => {
          throw new Error("jj is missing");
        },
        prepare: async () => ({ kind: "cancelled" }),
        apply: async () => ({ kind: "not-run", reason: "cancelled" }),
        dispose: () => {},
      },
    }).mutations!;
    await expect(mutations.availability({ cwd: "/repo" })).rejects.toThrow("jj is missing");
  });
});

describe("toInternalVcsAdapter detection ids", () => {
  test("forces a mismatched detection id back to the registered adapter id", () => {
    const mismatches: string[] = [];
    const adapter = toInternalVcsAdapter(
      {
        id: "hg",
        name: "Mercurial",
        // A detection id that disagrees with the registered one is the bug this
        // guards: it used to flow into `getVcsAdapter`, which owns no adapter by
        // that name and aborts the whole session with "Unsupported VCS".
        detect: (cwd: string) => ({ id: "mercurial", repoRoot: cwd }),
      },
      (returnedId) => mismatches.push(returnedId),
    );

    expect(adapter.detect("/repo")).toEqual({ id: "hg", repoRoot: "/repo" });
    expect(mismatches).toEqual(["mercurial"]);
  });

  test("reports one mismatch per adapter however often detection runs", () => {
    const mismatches: string[] = [];
    const adapter = toInternalVcsAdapter(
      {
        id: "hg",
        name: "Mercurial",
        detect: (cwd: string) => ({ id: "mercurial", repoRoot: cwd }),
      },
      (returnedId) => mismatches.push(returnedId),
    );

    adapter.detect("/repo");
    adapter.detect("/repo");
    adapter.detect("/other");

    expect(mismatches).toEqual(["mercurial"]);
  });

  test("preserves terminal-safe adapter ids that begin with a dash", () => {
    const adapter = toInternalVcsAdapter({
      id: "-custom",
      name: "Custom",
      detect: () => ({ id: "-custom", repoRoot: "/repo" }),
    });

    expect(adapter.id).toBe("-custom");
    expect(adapter.detect("/repo")).toEqual({ id: "-custom", repoRoot: "/repo" });
  });

  test("passes a matching detection through untouched, with no diagnostic", () => {
    const mismatches: string[] = [];
    const detection = { id: "hg", repoRoot: "/repo" };
    const adapter = toInternalVcsAdapter(
      { id: "hg", name: "Mercurial", detect: () => detection },
      (returnedId) => mismatches.push(returnedId),
    );

    expect(adapter.detect("/repo")).toEqual(detection);
    expect(mismatches).toEqual([]);
  });

  test("snapshots and sanitizes adapter metadata before it reaches diagnostics", () => {
    let nameReads = 0;
    const adapter = toInternalVcsAdapter({
      id: "demo",
      get name() {
        nameReads += 1;
        return nameReads === 1 ? "Demo\x1b[2J" : "Changed";
      },
      detect: () => null,
    });
    expect(adapter.name).toBe("Demo");
    expect(nameReads).toBe(1);
  });

  test("treats a detection without a usable repoRoot as no detection", () => {
    // `detectVcs` measures distance with `path.relative(detected.repoRoot, cwd)`,
    // and does it outside its own per-adapter try/catch — so a missing repoRoot
    // used to throw straight past detection and abort startup.
    for (const detection of [
      { id: "hg" },
      { id: "hg", repoRoot: undefined },
      { id: "hg", repoRoot: "" },
      { id: "hg", repoRoot: 7 },
      { id: "hg", repoRoot: null },
    ]) {
      const adapter = toInternalVcsAdapter({
        id: "hg",
        name: "Mercurial",
        detect: () => detection as { id: string; repoRoot: string },
      });

      expect(adapter.detect("/repo")).toBeNull();
    }
  });

  test("registers generic CLI commands through the current API", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    const handler = () => ({ kind: "exit" as const });

    runExtensionFactory({
      metadata: bundledMetadata("tools"),
      registry,
      issues,
      factory: (hunk) => {
        expect(hunk.apiVersion).toBe(HUNK_EXTENSION_API_VERSION);
        hunk.registerCliCommand(
          { name: "greptile", summary: "Work with Greptile", usage: "<action>" },
          handler,
        );
      },
    });

    expect(issues).toEqual([]);
    expect(registry.cliCommands).toEqual([
      {
        extensionId: "tools",
        command: { name: "greptile", summary: "Work with Greptile", usage: "<action>" },
        handler,
      },
    ]);
  });

  test("rejects reserved CLI names and rolls back earlier registrations", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];

    runExtensionFactory({
      metadata: bundledMetadata("broken-cli"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerCliCommand({ name: "tools", summary: "Tools" }, () => ({ kind: "exit" }));
        hunk.registerCliCommand({ name: "diff", summary: "Shadow diff" }, () => ({
          kind: "exit",
        }));
      },
    });

    expect(registry.cliCommands).toEqual([]);
    expect(issues[0]?.message).toContain('cannot replace built-in command "diff"');
  });

  test("treats a non-detection return value as no detection", () => {
    const adapter = toInternalVcsAdapter({
      id: "hg",
      name: "Mercurial",
      // Only an untyped extension can produce this, and it must not become a
      // detection object whose `repoRoot` is undefined.
      detect: () => "yes" as unknown as { id: string; repoRoot: string },
    });

    expect(adapter.detect("/repo")).toBeNull();
  });

  test("records the mismatch on the registry when registered through the public API", () => {
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];

    runExtensionFactory({
      metadata: bundledMetadata("hg-ext"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerVcsAdapter({
          id: "hg",
          name: "Mercurial",
          detect: (cwd: string) => ({ id: "mercurial", repoRoot: cwd }),
        });
      },
    });

    expect(issues).toEqual([]);
    const adapter = registry.vcsAdapters[0]?.adapter;
    expect(adapter?.detect("/repo")).toEqual({ id: "hg", repoRoot: "/repo" });
    expect(registry.logs).toEqual([
      {
        extensionId: "hg-ext",
        message:
          'VCS adapter "hg" returned detection id "mercurial" • using the registered id instead',
      },
    ]);
  });
});

describe("toInternalVcsAdapter history boundary", () => {
  test("requires providers to own selected-item review planning", () => {
    expect(() =>
      toInternalVcsAdapter({
        id: "incomplete",
        name: "Incomplete",
        detect: () => null,
        history: {
          open: () => ({
            read: async () => ({ commits: [], done: true }),
            close() {},
          }),
        } as never,
      }),
    ).toThrow("history must provide open() and planReview() functions");
    expect(() =>
      toInternalVcsAdapter({
        id: "invalid-range",
        name: "Invalid range",
        detect: () => null,
        history: {
          open: () => ({ read: async () => ({ commits: [], done: true }), close() {} }),
          planReview: () => ({ kind: "revision-show", revisionId: "revision" }),
          planRangeReview: true,
        } as never,
      }),
    ).toThrow("history must provide open() and planReview() functions");
  });

  test("rejects a single-revision action from range planning", async () => {
    const adapter = toInternalVcsAdapter({
      id: "bad-range-plan",
      name: "Bad range plan",
      detect: () => null,
      history: {
        open: () => ({ read: async () => ({ commits: [], done: true }), close() {} }),
        planReview: (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
        planRangeReview: (() => ({ kind: "revision-show", revisionId: "only-one" })) as never,
      },
    });
    const commit = {
      revisionId: "revision",
      displayId: "revision",
      parentRevisionIds: [],
      subject: "Revision",
      authorName: "Ada",
      authoredAt: "2026-01-01T00:00:00Z",
      decorations: [],
    };
    await expect(
      adapter.history!.planRangeReview!(
        { newestCommit: commit, oldestCommit: commit },
        { cwd: "/repo" },
      ),
    ).rejects.toThrow("must return a revision-range action");
  });

  test("wraps optional history watch hooks and converts provider failures", async () => {
    const plan = { coverage: "hybrid" as const, targets: [] };
    const adapter = toInternalVcsAdapter({
      id: "history-watch",
      name: "History watch",
      detect: () => null,
      history: {
        open: () => ({ read: async () => ({ commits: [], done: true }), close() {} }),
        planReview: (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
        watchPlan: () => plan,
        watchSignature: async (_input, { signal }) => {
          signal?.throwIfAborted();
          return "signature";
        },
      },
    });
    expect(adapter.history!.watchPlan!({}, { cwd: "/repo" })).toEqual(plan);
    await expect(adapter.history!.watchSignature!({}, { cwd: "/repo" })).resolves.toBe("signature");
    const legacy = toInternalVcsAdapter({
      id: "legacy-history",
      name: "Legacy history",
      detect: () => null,
      history: {
        open: () => ({ read: async () => ({ commits: [], done: true }), close() {} }),
        planReview: (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
      },
    });
    expect(legacy.history!.watchPlan).toBeUndefined();
    expect(legacy.history!.watchSignature).toBeUndefined();
  });

  test("checks what the history watch hooks are, and what they return", async () => {
    const define = (hooks: Record<string, unknown>) =>
      toInternalVcsAdapter({
        id: "watched",
        name: "Watched",
        detect: () => null,
        history: {
          open: () => ({ read: async () => ({ commits: [], done: true }), close() {} }),
          planReview: (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
          ...hooks,
        },
      }).history!;
    for (const name of ["watchSignature", "watchPlan"])
      expect(() => define({ [name]: "poll" })).toThrow(
        `registerVcsAdapter history ${name} must be a function.`,
      );

    const context = { cwd: "/repo" };
    for (const result of [undefined, 7, Promise.resolve(null), { signature: "s" }])
      await expect(
        define({ watchSignature: () => result }).watchSignature!({}, context),
      ).rejects.toThrow("VCS history watchSignature must return a string.");
    expect(await define({ watchSignature: () => "now" }).watchSignature!({}, context)).toBe("now");

    const directory = resolve("/repo/.vcs");
    const entries = {
      kind: "directory-entries",
      directory,
      entries: [join(directory, "HEAD")],
      sources: ["vcs-metadata"],
    };
    const tree = { kind: "directory-tree", directory, ignoredRoots: [], sources: ["worktree"] };
    const plan = (value: unknown) => define({ watchPlan: () => value }).watchPlan!({}, context);
    const good = { coverage: "hybrid", targets: [entries, tree] };
    expect(plan(good)).toEqual(good as never);
    expect(plan({ coverage: "poll-only", targets: [], extra: 1 })).toEqual({
      coverage: "poll-only",
      targets: [],
    });
    for (const [value, reason] of [
      [undefined, "it must be an object"],
      [Promise.resolve(good), "coverage must be hybrid or poll-only"],
      [{ ...good, coverage: "all" }, "coverage must be hybrid or poll-only"],
      [{ ...good, targets: Array(65).fill(tree) }, "targets must be an array of at most 64"],
      [{ ...good, targets: [entries, null] }, "target 2 must be an object"],
      [
        { ...good, targets: [{ ...tree, kind: "file" }] },
        "target 1 kind must be directory-entries or directory-tree",
      ],
      [
        { ...good, targets: [{ ...tree, directory: ".vcs" }] },
        "target 1 directory must be an absolute path",
      ],
      [
        { ...good, targets: [{ ...entries, entries: [join(directory, "refs", "heads")] }] },
        "target 1 entries must be absolute paths directly inside its directory",
      ],
      [
        { ...good, targets: [{ ...tree, ignoredRoots: ["objects"] }] },
        "target 1 ignoredRoots must be absolute paths",
      ],
      [
        { ...good, targets: [{ ...tree, sources: ["moon"] }] },
        "target 1 sources must be known watch sources",
      ],
    ] as const)
      expect(() => plan(value), reason).toThrow(
        `VCS history watchPlan returned an invalid plan: ${reason}.`,
      );
  });

  test("hands a provider's working-copy record step through, and refuses one that isn't callable", async () => {
    const recorded: string[] = [];
    const define = (recordWorkingCopy: unknown) =>
      toInternalVcsAdapter({
        id: "record",
        name: "Record",
        detect: () => null,
        history: {
          open: () => ({ read: async () => ({ commits: [], done: true }), close() {} }),
          planReview: (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
          recordWorkingCopy: recordWorkingCopy as undefined,
        },
      }).history!;
    await define(({ cwd }: { cwd: string }) => void recorded.push(cwd)).recordWorkingCopy!({
      cwd: "/repo",
    });
    expect(recorded).toEqual(["/repo"]);
    await expect(
      define(() => {
        throw new HunkExtensionUserError("The working copy is stale");
      }).recordWorkingCopy!({ cwd: "/repo" }),
    ).rejects.toThrow("The working copy is stale");
    expect(define(undefined).recordWorkingCopy).toBeUndefined();
    expect(() => define(true)).toThrow("open() and planReview() functions");
  });

  test("copies and sanitizes bounded history pages", async () => {
    const commit = {
      revisionId: "a".repeat(40),
      displayId: "aaaaaaaa",
      parentRevisionIds: [] as string[],
      subject: "safe\x1b]52;c;cHdu\x07\nspoof",
      authorName: "Ada\rLovelace",
      authoredAt: "2026-01-01T00:00:00Z",
      decorations: [{ kind: "head" as const, label: "HEAD\x1b[2J" }],
    };
    let closed = 0;
    const adapter = toInternalVcsAdapter({
      id: "demo",
      name: "Demo",
      detect: () => null,
      history: {
        open: () => ({
          read: async () => ({ commits: [commit], done: true }),
          close: () => {
            closed += 1;
          },
        }),
        planReview: (selected) => ({
          kind: "revision-show",
          revisionId: selected.revisionId,
        }),
      },
    });
    const source = await adapter.history!.open({}, { cwd: "/repo" });
    const page = await source.read({ limit: 1 });

    expect(page.commits[0]?.subject).toBe("safespoof");
    expect(page.commits[0]?.authorName).toBe("AdaLovelace");
    expect(page.commits[0]?.decorations[0]?.label).toBe("HEAD");
    expect(page.commits[0]).not.toBe(commit);
    expect(closed).toBe(1);
  });

  test("passes followsLogicalChange on, and refuses any value but true", async () => {
    const plan = async (followsLogicalChange?: unknown) => {
      const adapter = toInternalVcsAdapter({
        id: "demo",
        name: "Demo",
        detect: () => null,
        history: {
          open: () => ({ read: async () => ({ commits: [], done: true }), close: () => undefined }),
          planReview: (selected) => ({
            kind: "revision-show",
            revisionId: selected.logicalId ?? selected.revisionId,
            ...(followsLogicalChange === undefined
              ? {}
              : { followsLogicalChange: followsLogicalChange as true }),
          }),
        },
      });
      return await adapter.history!.planReview(
        {
          revisionId: "a".repeat(40),
          displayId: "change",
          logicalId: "change",
          parentRevisionIds: [],
          subject: "Subject",
          authorName: "Ada",
          authoredAt: "2026-01-01T00:00:00Z",
          decorations: [],
        },
        { cwd: "/repo" },
      );
    };
    expect(await plan()).toEqual({ kind: "revision-show", revisionId: "change" });
    expect(await plan(true)).toEqual({
      kind: "revision-show",
      revisionId: "change",
      followsLogicalChange: true,
    });
    for (const value of [false, "yes", 1])
      await expect(plan(value)).rejects.toThrow("VCS history planReview() followsLogicalChange");
  });

  test("rejects unsafe revision ids and required display fields erased by sanitization", async () => {
    const validCommit = {
      revisionId: "a".repeat(40),
      displayId: "aaaaaaaa",
      parentRevisionIds: [] as string[],
      subject: "Safe subject",
      authorName: "Ada",
      authoredAt: "2026-01-01T00:00:00Z",
      decorations: [],
    };
    const readCommit = async (commit: typeof validCommit) => {
      const adapter = toInternalVcsAdapter({
        id: "adversarial",
        name: "Adversarial",
        detect: () => null,
        history: {
          open: () => ({
            read: async () => ({ commits: [commit], done: true }),
            close() {},
          }),
          planReview: (selected) => ({
            kind: "revision-show",
            revisionId: selected.revisionId,
          }),
        },
      });
      return adapter
        .history!.open({}, { cwd: "/repo" })
        .then((source) => source.read({ limit: 1 }));
    };

    await expect(readCommit({ ...validCommit, revisionId: `unsafe\tid` })).rejects.toThrow(
      "terminal-safe immutable revision id",
    );
    for (const field of ["displayId", "subject", "authorName"] as const) {
      await expect(readCommit({ ...validCommit, [field]: "\x1b[2J" })).rejects.toThrow(
        `${field} must remain non-empty after sanitization`,
      );
    }
  });

  test("rejects tabs in provider-owned review action revision ids", async () => {
    const commit = {
      revisionId: "a".repeat(40),
      displayId: "aaaaaaaa",
      parentRevisionIds: [] as string[],
      subject: "Safe subject",
      authorName: "Ada",
      authoredAt: "2026-01-01T00:00:00Z",
      decorations: [],
    };
    const adapter = toInternalVcsAdapter({
      id: "adversarial-plan",
      name: "Adversarial plan",
      detect: () => null,
      history: {
        open: () => ({
          read: async () => ({ commits: [], done: true }),
          close() {},
        }),
        planReview: () => ({ kind: "revision-show", revisionId: "unsafe\tid" }),
      },
    });

    await expect(adapter.history!.planReview(commit, { cwd: "/repo" })).rejects.toThrow(
      "terminal-safe immutable revision id",
    );
  });

  test("snapshots source, page, commit, and decoration accessors exactly once", async () => {
    const reads = { sourceRead: 0, commits: 0, subject: 0, label: 0 };
    const commit = {
      revisionId: "a".repeat(40),
      displayId: "aaaaaaaa",
      parentRevisionIds: [],
      get subject() {
        reads.subject += 1;
        return reads.subject === 1 ? "Stable" : "Changed";
      },
      authorName: "Ada",
      authoredAt: "2026-01-01T00:00:00Z",
      decorations: [
        {
          kind: "tag",
          get label() {
            reads.label += 1;
            return reads.label === 1 ? "v1" : "changed";
          },
        },
      ],
    };
    const page = {
      get commits() {
        reads.commits += 1;
        return reads.commits === 1 ? [commit] : [{}, {}];
      },
      done: true,
    };
    const publicSource = {
      get read() {
        reads.sourceRead += 1;
        return async () => page;
      },
      close() {},
    };
    const adapter = toInternalVcsAdapter({
      id: "demo",
      name: "Demo",
      detect: () => null,
      history: {
        open: () => publicSource as never,
        planReview: (selected) => ({
          kind: "revision-show",
          revisionId: selected.revisionId,
        }),
      },
    });
    const source = await adapter.history!.open({}, { cwd: "/repo" });
    const result = await source.read({ limit: 1 });
    expect(result.commits[0]?.subject).toBe("Stable");
    expect(result.commits[0]?.decorations[0]?.label).toBe("v1");
    expect(reads).toEqual({ sourceRead: 1, commits: 1, subject: 1, label: 1 });
  });

  test("closes malformed and over-limit sources once", async () => {
    let closed = 0;
    const adapter = toInternalVcsAdapter({
      id: "demo",
      name: "Demo",
      detect: () => null,
      history: {
        open: () => ({
          read: async () => ({ commits: [{}, {}], done: false }) as never,
          close: () => {
            closed += 1;
          },
        }),
        planReview: (selected) => ({
          kind: "revision-show",
          revisionId: selected.revisionId,
        }),
      },
    });
    const source = await adapter.history!.open({}, { cwd: "/repo" });
    await expect(source.read({ limit: 1 })).rejects.toThrow("more commits");
    await source.close();
    expect(closed).toBe(1);
  });

  test("preserves custom-provider paging and provider-owned opaque review plans", async () => {
    const root = {
      revisionId: "opaque:root/revision",
      displayId: "root",
      parentRevisionIds: [],
      subject: "Root",
      authorName: "Ada",
      authoredAt: "2026-01-01T00:00:00Z",
      decorations: [],
    };
    const child = {
      ...root,
      revisionId: "opaque:child/revision",
      displayId: "child",
      parentRevisionIds: [root.revisionId],
      subject: "Child",
    };
    let page = 0;
    let plannedParent: string | undefined;
    const adapter = toInternalVcsAdapter({
      id: "opaque",
      name: "Opaque VCS",
      detect: (cwd) => ({ id: "opaque", repoRoot: cwd }),
      history: {
        open: () => ({
          read: async () =>
            page++ === 0 ? { commits: [child], done: false } : { commits: [root], done: true },
          close() {},
        }),
        planReview: (selected, _context, options) => {
          plannedParent = options?.parentRevisionId;
          return selected.parentRevisionIds.length
            ? {
                kind: "revision-range",
                fromRevisionId:
                  options?.parentRevisionId ?? `opaque:base-for/${selected.revisionId}`,
                toRevisionId: selected.revisionId,
              }
            : { kind: "revision-show", revisionId: `opaque:root-view/${selected.revisionId}` };
        },
        planRangeReview: (selection, _context, options) => ({
          kind: "revision-range",
          fromRevisionId:
            options?.parentRevisionId ?? `opaque:base-for/${selection.oldestCommit.revisionId}`,
          toRevisionId: selection.newestCommit.revisionId,
        }),
      },
    });

    const source = await adapter.history!.open({}, { cwd: "/repo" });
    expect((await source.read({ limit: 1 })).commits.map((commit) => commit.revisionId)).toEqual([
      child.revisionId,
    ]);
    expect((await source.read({ limit: 1 })).commits.map((commit) => commit.revisionId)).toEqual([
      root.revisionId,
    ]);
    await expect(adapter.history!.planReview(child, { cwd: "/repo" })).resolves.toEqual({
      kind: "revision-range",
      fromRevisionId: `opaque:base-for/${child.revisionId}`,
      toRevisionId: child.revisionId,
    });
    await expect(
      adapter.history!.planReview(child, { cwd: "/repo" }, { parentRevisionId: root.revisionId }),
    ).resolves.toEqual({
      kind: "revision-range",
      fromRevisionId: root.revisionId,
      toRevisionId: child.revisionId,
    });
    expect(plannedParent).toBe(root.revisionId);
    await expect(
      adapter.history!.planRangeReview!(
        { newestCommit: child, oldestCommit: child },
        { cwd: "/repo" },
        { parentRevisionId: root.revisionId },
      ),
    ).resolves.toEqual({
      kind: "revision-range",
      fromRevisionId: root.revisionId,
      toRevisionId: child.revisionId,
    });
    await expect(
      adapter.history!.planRangeReview!(
        { newestCommit: child, oldestCommit: root },
        { cwd: "/repo" },
        { parentRevisionId: child.revisionId },
      ),
    ).rejects.toThrow("oldest commit's parents");
    await expect(adapter.history!.planReview(root, { cwd: "/repo" })).resolves.toEqual({
      kind: "revision-show",
      revisionId: `opaque:root-view/${root.revisionId}`,
    });
  });

  test("rejects parent-before-child ordering across page boundaries", async () => {
    const commit = (revisionId: string, parentRevisionIds: string[]) => ({
      revisionId,
      displayId: revisionId,
      parentRevisionIds,
      subject: revisionId,
      authorName: "Ada",
      authoredAt: "2026-01-01T00:00:00Z",
      decorations: [],
    });
    let page = 0;
    const adapter = toInternalVcsAdapter({
      id: "misordered",
      name: "Misordered",
      detect: () => null,
      history: {
        open: () => ({
          read: async () =>
            page++ === 0
              ? { commits: [commit("parent", [])], done: false }
              : { commits: [commit("child", ["parent"])], done: true },
          close() {},
        }),
        planReview: (selected) => ({
          kind: "revision-show",
          revisionId: selected.revisionId,
        }),
      },
    });
    const source = await adapter.history!.open({}, { cwd: "/repo" });
    await source.read({ limit: 1 });
    await expect(source.read({ limit: 1 })).rejects.toThrow(
      "VCS history returned parent parent before child child.",
    );
  });

  test("drops a bad displayIdUniqueLength and still loads the commit", async () => {
    const values = [0, -1, 2.5, Number.NaN, "3", 9, 1, 8];
    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    runExtensionFactory({
      metadata: bundledMetadata("boundary-vcs"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerVcsAdapter({
          id: "boundary-vcs",
          name: "Boundary VCS",
          detect: () => null,
          history: {
            open: () => ({
              read: async () => ({
                commits: values.map((value, index) => ({
                  revisionId: String(index + 1).repeat(40),
                  displayId: "abcdefgh",
                  displayIdUniqueLength: value as number,
                  parentRevisionIds: [],
                  subject: "Subject",
                  authorName: "Ada",
                  authoredAt: "2026-01-01T00:00:00Z",
                  decorations: [],
                })),
                done: true,
              }),
              close() {},
            }),
            planReview: (selected) => ({ kind: "revision-show", revisionId: selected.revisionId }),
          },
        });
      },
    });

    expect(issues).toEqual([]);
    const source = await registry.vcsAdapters[0]!.adapter.history!.open({}, { cwd: "/repo" });
    const result = await source.read({ limit: 10 });
    await source.close();

    expect(result.commits.map((commit) => commit.displayIdUniqueLength)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      1,
      8,
    ]);
    expect("displayIdUniqueLength" in result.commits[0]!).toBe(false);
  });

  test("preserves validated isEmpty true and false through real extension registration and history source", async () => {
    let getterReads = 0;
    const baseCommit = {
      revisionId: "1".repeat(40),
      displayId: "11111111",
      parentRevisionIds: [],
      subject: "Empty revision",
      body: "Semantic body.",
      authorName: "Ada Lovelace",
      authorEmail: "ada@example.com",
      authoredAt: "2026-01-01T00:00:00Z",
      decorations: [],
      logicalId: "change-1",
    };
    const emptyCommit = {
      ...baseCommit,
      revisionId: "2".repeat(40),
      displayId: "22222222",
      get isEmpty() {
        getterReads += 1;
        return true;
      },
    };
    const nonemptyCommit = {
      ...baseCommit,
      revisionId: "3".repeat(40),
      displayId: "33333333",
      isEmpty: false,
    };
    const legacyCommit = {
      ...baseCommit,
      revisionId: "4".repeat(40),
      displayId: "44444444",
    };

    const registry = createEmptyExtensionRegistry();
    const issues: ExtensionLoadIssue[] = [];
    runExtensionFactory({
      metadata: bundledMetadata("boundary-vcs"),
      registry,
      issues,
      factory: (hunk) => {
        hunk.registerVcsAdapter({
          id: "boundary-vcs",
          name: "Boundary VCS",
          detect: () => null,
          history: {
            open: () => ({
              read: async () => ({
                commits: [emptyCommit, nonemptyCommit, legacyCommit],
                done: true,
              }),
              close() {},
            }),
            planReview: (selected) => ({
              kind: "revision-show",
              revisionId: selected.revisionId,
            }),
          },
        });
      },
    });

    expect(issues).toEqual([]);
    const adapter = registry.vcsAdapters[0]?.adapter;
    expect(adapter).toBeDefined();
    const source = await adapter!.history!.open({}, { cwd: "/repo" });
    const result = await source.read({ limit: 10 });
    await source.close();

    expect(getterReads).toBe(1);
    expect(result.commits).toHaveLength(3);
    expect(result.commits[0]!.isEmpty).toBe(true);
    expect(result.commits[0]!.subject).toBe("Empty revision");
    expect(result.commits[0]!.body).toBe("Semantic body.");
    expect(result.commits[0]!.logicalId).toBe("change-1");
    expect(result.commits[1]!.isEmpty).toBe(false);
    expect(result.commits[1]!.subject).toBe("Empty revision");
    expect(result.commits[2]!.isEmpty).toBeUndefined();
    expect("isEmpty" in result.commits[2]!).toBe(false);
  });

  test("rejects non-boolean isEmpty values without modifying semantic data", async () => {
    const invalidValues = ["true", "false", 1, 0, null, {}, []];
    for (const invalid of invalidValues) {
      const commit = {
        revisionId: "5".repeat(40),
        displayId: "55555555",
        parentRevisionIds: [],
        subject: "Subject unchanged",
        authorName: "Ada",
        authoredAt: "2026-01-01T00:00:00Z",
        decorations: [],
        isEmpty: invalid as never,
      };
      const adapter = toInternalVcsAdapter({
        id: "invalid-empty-vcs",
        name: "Invalid Empty VCS",
        detect: () => null,
        history: {
          open: () => ({
            read: async () => ({ commits: [commit], done: true }),
            close() {},
          }),
          planReview: (selected) => ({
            kind: "revision-show",
            revisionId: selected.revisionId,
          }),
        },
      });
      const source = await adapter.history!.open({}, { cwd: "/repo" });
      await expect(source.read({ limit: 1 })).rejects.toThrow(
        "VCS history commit isEmpty must be a boolean when present.",
      );
    }
  });
  for (const field of ["isDivergent", "hasConflict"] as const) {
    for (const pageSize of [1, 3])
      test(`preserves validated ${field} through real registration with ${pageSize}-commit pages`, async () => {
        let getterReads = 0;
        const baseCommit = {
          revisionId: "1".repeat(40),
          displayId: "11111111",
          parentRevisionIds: [],
          subject: "Empty revision",
          body: "Semantic body.",
          authorName: "Ada Lovelace",
          authorEmail: "ada@example.com",
          authoredAt: "2026-01-01T00:00:00Z",
          decorations: [],
          logicalId: "change-1",
        };
        const emptyCommit = {
          ...baseCommit,
          revisionId: "2".repeat(40),
          displayId: "22222222",
          get [field]() {
            getterReads += 1;
            return true;
          },
        };
        const nonemptyCommit = {
          ...baseCommit,
          revisionId: "3".repeat(40),
          displayId: "33333333",
          [field]: false,
        };
        const legacyCommit = {
          ...baseCommit,
          revisionId: "4".repeat(40),
          displayId: "44444444",
        };

        let cursor = 0;
        const commits = [emptyCommit, nonemptyCommit, legacyCommit];
        const registry = createEmptyExtensionRegistry();
        const issues: ExtensionLoadIssue[] = [];
        runExtensionFactory({
          metadata: bundledMetadata("divergent-vcs"),
          registry,
          issues,
          factory: (hunk) => {
            hunk.registerVcsAdapter({
              id: "divergent-vcs",
              name: "Boundary VCS",
              detect: () => null,
              history: {
                open: () => ({
                  read: async () => {
                    const page = commits.slice(cursor, cursor + pageSize);
                    cursor += page.length;
                    return { commits: page, done: cursor === commits.length };
                  },
                  close() {},
                }),
                planReview: (selected) => ({
                  kind: "revision-show",
                  revisionId: selected.revisionId,
                }),
              },
            });
          },
        });

        expect(issues).toEqual([]);
        const adapter = registry.vcsAdapters[0]?.adapter;
        expect(adapter).toBeDefined();
        const source = await adapter!.history!.open({}, { cwd: "/repo" });
        let page = await source.read({ limit: pageSize });
        const result = { commits: [...page.commits] };
        while (!page.done) {
          page = await source.read({ limit: pageSize });
          result.commits.push(...page.commits);
        }
        await source.close();

        expect(getterReads).toBe(1);
        expect(result.commits).toHaveLength(3);
        expect(result.commits[0]![field]).toBe(true);
        expect(result.commits[0]!.subject).toBe("Empty revision");
        expect(result.commits[0]!.body).toBe("Semantic body.");
        expect(result.commits[0]!.logicalId).toBe("change-1");
        expect(result.commits[1]![field]).toBe(false);
        expect(result.commits[1]!.subject).toBe("Empty revision");
        expect(result.commits[2]![field]).toBeUndefined();
        expect(field in result.commits[2]!).toBe(false);
      });

    test(`rejects non-boolean ${field} values without modifying semantic data`, async () => {
      const invalidValues = ["true", "false", 1, 0, null, {}, []];
      for (const invalid of invalidValues) {
        const commit = {
          revisionId: "5".repeat(40),
          displayId: "55555555",
          parentRevisionIds: [],
          subject: "Subject unchanged",
          authorName: "Ada",
          authoredAt: "2026-01-01T00:00:00Z",
          decorations: [],
          [field]: invalid as never,
        };
        const adapter = toInternalVcsAdapter({
          id: "invalid-divergent-vcs",
          name: "Invalid Empty VCS",
          detect: () => null,
          history: {
            open: () => ({
              read: async () => ({ commits: [commit], done: true }),
              close() {},
            }),
            planReview: (selected) => ({
              kind: "revision-show",
              revisionId: selected.revisionId,
            }),
          },
        });
        const source = await adapter.history!.open({}, { cwd: "/repo" });
        await expect(source.read({ limit: 1 })).rejects.toThrow(
          `VCS history commit ${field} must be a boolean when present.`,
        );
      }
    });
  }
});

/** Exercise the real extension boundary with controlled optional metadata. */
function createHk93TestAdapter(source: unknown) {
  return toInternalVcsAdapter({
    id: "hk93-test",
    name: "Test",
    detect: () => null,
    history: {
      open: () => source as never,
      planReview: (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
    },
  });
}

test("HK-93 history metadata snapshots scope and cutoff accessors once and copies caller arrays", async () => {
  let scopes = 0,
    cuts = 0,
    boundaries = 0,
    closed = 0;
  const ids = ["hidden"];
  const scope = {
    kind: "bounded",
    get boundaryRevisionId() {
      boundaries++;
      return "boundary";
    },
  };
  const commit = {
    revisionId: "child",
    displayId: "child",
    parentRevisionIds: ["hidden"],
    graphParentRevisionIds: [],
    subject: "Child",
    authorName: "Ada",
    authoredAt: "2026-10-10T00:00:00Z",
    decorations: [],
    get graphCutoffParentRevisionIds() {
      cuts++;
      return ids;
    },
  };
  const source = await createHk93TestAdapter({
    get scope() {
      scopes++;
      return scope;
    },
    read: async () => ({ commits: [commit], done: false }),
    close() {
      closed++;
    },
  }).history!.open({}, { cwd: "." });
  const page = await source.read({ limit: 1 });
  ids[0] = "mutated";
  scope.kind = "mutated";
  expect(source.scope).toEqual({ kind: "bounded", boundaryRevisionId: "boundary" });
  expect(page.commits[0]?.graphCutoffParentRevisionIds).toEqual(["hidden"]);
  expect([scopes, cuts, boundaries]).toEqual([1, 1, 1]);
  await source.close();
  expect(closed).toBe(1);
});

test("HK-93 history metadata rejects malformed scope with captured close once and primary error", async () => {
  for (const scope of [
    null,
    { kind: "wrong" },
    { kind: "bounded" },
    { kind: "bounded", boundaryRevisionId: "bad\tid" },
    { kind: "fallback", reason: "wrong" },
  ]) {
    let closed = 0;
    await expect(
      createHk93TestAdapter({
        scope,
        read: async () => ({ commits: [], done: true }),
        close() {
          closed++;
          throw new Error("cleanup failed");
        },
      }).history!.open({}, { cwd: "." }),
    ).rejects.toThrow(/scope|boundary/);
    expect(closed).toBe(1);
  }
  let closed = 0;
  await expect(
    createHk93TestAdapter({
      get scope() {
        throw new Error("scope getter failed");
      },
      read: async () => ({ commits: [], done: true }),
      close() {
        closed++;
      },
    }).history!.open({}, { cwd: "." }),
  ).rejects.toThrow("scope getter failed");
  expect(closed).toBe(1);
});

test("HK-93 history metadata rejects false cuts, duplicates, reordering and ordinary overlap", async () => {
  for (const [cuts, graph] of [
    ["wrong", []],
    [["nonparent"], []],
    [["a", "a"], []],
    [["b", "a"], []],
    [["a"], ["a"]],
  ] as const) {
    let closed = 0;
    const commit = {
      revisionId: "child",
      displayId: "child",
      parentRevisionIds: ["a", "b"],
      graphParentRevisionIds: graph,
      graphCutoffParentRevisionIds: cuts,
      subject: "Child",
      authorName: "Ada",
      authoredAt: "2026-10-10T00:00:00Z",
      decorations: [],
    };
    const source = await createHk93TestAdapter({
      read: async () => ({ commits: [commit], done: true }),
      close() {
        closed++;
      },
    }).history!.open({}, { cwd: "." });
    await expect(source.read({ limit: 1 })).rejects.toThrow(/cutoff/);
    expect(closed).toBe(1);
  }
});

test("workspace metadata is snapshotted once, retained on refs and rejected on other kinds", async () => {
  let reads = 0;
  const commit = {
    revisionId: "a".repeat(40),
    displayId: "aaaaaaaa",
    parentRevisionIds: [],
    subject: "Workspace",
    authorName: "Ada",
    authoredAt: "2026-01-01T00:00:00Z",
    decorations: [
      {
        kind: "ref",
        label: "@peer",
        get workspaceName() {
          reads += 1;
          return reads === 1 ? "peer" : "changed";
        },
      },
    ],
  };
  const open = (decorations: unknown) => {
    const adapter = toInternalVcsAdapter({
      id: "workspace-test",
      name: "Workspace test",
      detect: () => null,
      history: {
        open: () => ({
          read: async () => ({ commits: [{ ...commit, decorations }], done: true }) as never,
          close() {},
        }),
        planReview: (selected) => ({ kind: "revision-show", revisionId: selected.revisionId }),
      },
    });
    return adapter.history!.open({}, { cwd: process.cwd() });
  };
  const source = await open(commit.decorations);
  try {
    const page = await source.read({ limit: 1 });
    expect(page.commits[0]!.decorations).toEqual([
      { kind: "ref", label: "@peer", workspaceName: "peer" },
    ]);
    expect(reads).toBe(1);
  } finally {
    await source.close();
  }
  for (const decorations of [
    [{ kind: "tag", label: "release", workspaceName: "peer" }],
    [{ kind: "head", label: "@", workspaceName: "peer" }],
    [{ kind: "ref", label: "@peer", workspaceName: false }],
    [{ kind: "ref", label: "@peer", workspaceName: "" }],
  ]) {
    const invalid = await open(decorations);
    try {
      await expect(invalid.read({ limit: 1 })).rejects.toThrow(/workspace/);
    } finally {
      await invalid.close();
    }
  }
});

test("HK-92.2 decoration cap: a commit may carry 256 decorations, not 257", async () => {
  const open = (count: number) =>
    toInternalVcsAdapter({
      id: "workspace-test",
      name: "Workspace test",
      detect: () => null,
      history: {
        open: () => ({
          read: async () =>
            ({
              commits: [
                {
                  revisionId: "a".repeat(40),
                  displayId: "aaaaaaaa",
                  parentRevisionIds: [],
                  subject: "Workspace",
                  authorName: "Ada",
                  authoredAt: "2026-01-01T00:00:00Z",
                  decorations: Array.from({ length: count }, (_, index) => ({
                    kind: "ref",
                    label: `@w${index}`,
                    workspaceName: `w${index}`,
                  })),
                },
              ],
              done: true,
            }) as never,
          close() {},
        }),
        planReview: (selected) => ({ kind: "revision-show", revisionId: selected.revisionId }),
      },
    }).history!.open({}, { cwd: process.cwd() });
  const accepted = await open(256);
  try {
    expect((await accepted.read({ limit: 1 })).commits[0]!.decorations).toHaveLength(256);
  } finally {
    await accepted.close();
  }
  const rejected = await open(257);
  try {
    await expect(rejected.read({ limit: 1 })).rejects.toThrow(/more values than allowed/);
  } finally {
    await rejected.close();
  }
});

test("HK-92.2 accepts a workspace name that is only whitespace", async () => {
  // jj accepts these names and refuses only ""; a blank name must not fail the history page.
  const open = (decorations: unknown) =>
    toInternalVcsAdapter({
      id: "workspace-test",
      name: "Workspace test",
      detect: () => null,
      history: {
        open: () => ({
          read: async () =>
            ({
              commits: [
                {
                  revisionId: "a".repeat(40),
                  displayId: "aaaaaaaa",
                  parentRevisionIds: [],
                  subject: "Workspace",
                  authorName: "Ada",
                  authoredAt: "2026-01-01T00:00:00Z",
                  decorations,
                },
              ],
              done: true,
            }) as never,
          close() {},
        }),
        planReview: (selected) => ({ kind: "revision-show", revisionId: selected.revisionId }),
      },
    }).history!.open({}, { cwd: process.cwd() });
  for (const name of [" ", "\t", "\u00a0"]) {
    const source = await open([{ kind: "ref", label: `@${name}`, workspaceName: name }]);
    try {
      const page = await source.read({ limit: 1 });
      expect(page.commits[0]!.decorations[0]).toMatchObject({ kind: "ref", workspaceName: name });
    } finally {
      await source.close();
    }
  }
  for (const workspaceName of ["", false]) {
    const invalid = await open([{ kind: "ref", label: "@peer", workspaceName }]);
    try {
      await expect(invalid.read({ limit: 1 })).rejects.toThrow(/workspace/);
    } finally {
      await invalid.close();
    }
  }
});

/** Build an adapter whose history callbacks count calls and record the inputs they receive. */
function createHk191TestAdapter(
  options: { acceptsExpression?: unknown; source?: Record<string, unknown> } = {},
) {
  const calls = {
    open: [] as unknown[],
    watchSignature: [] as unknown[],
    watchPlan: [] as unknown[],
  };
  const history: Record<string, unknown> = {
    open: (input: unknown) => {
      calls.open.push(input);
      // A well-behaved provider echoes the exact expression it was given. Descriptors keep the
      // overrides' accessors lazy, so a throwing getter throws where the host reads it.
      return Object.defineProperties(
        {
          read: async () => ({ commits: [], done: true }),
          close() {},
          expression: (input as { expression?: string }).expression,
        },
        Object.getOwnPropertyDescriptors(options.source ?? {}),
      );
    },
    planReview: (commit: { revisionId: string }) => ({
      kind: "revision-show",
      revisionId: commit.revisionId,
    }),
    watchSignature: (input: unknown) => {
      calls.watchSignature.push(input);
      return "signature";
    },
    watchPlan: (input: unknown) => {
      calls.watchPlan.push(input);
      return { coverage: "poll-only", targets: [] };
    },
  };
  if (options.acceptsExpression !== undefined)
    history.acceptsExpression = options.acceptsExpression;
  const adapter = toInternalVcsAdapter({
    id: "hk191-test",
    name: "Test",
    detect: () => null,
    history: history as never,
  });
  return { adapter, history: adapter.history!, calls, raw: history };
}

const hk191Context = { cwd: "." };

/** Run one input through all three wrappers and report how many callbacks it reached. */
async function runHk191Wrappers(
  created: ReturnType<typeof createHk191TestAdapter>,
  input: unknown,
) {
  const outcomes: Array<"ok" | "rejected"> = [];
  const { history } = created;
  for (const run of [
    () => history.open(input as never, hk191Context),
    async () => history.watchSignature!(input as never, hk191Context),
    async () => history.watchPlan!(input as never, hk191Context),
  ]) {
    outcomes.push(
      await run().then(
        () => "ok" as const,
        () => "rejected" as const,
      ),
    );
  }
  return outcomes;
}

function hk191CallCounts(calls: ReturnType<typeof createHk191TestAdapter>["calls"]) {
  return [calls.open, calls.watchSignature, calls.watchPlan].map((entries) => entries.length);
}

const hk191Commit = {
  revisionId: "a",
  displayId: "a",
  parentRevisionIds: ["p"],
  subject: "Subject",
  authorName: "Ada",
  authoredAt: "2026-10-10T00:00:00Z",
  decorations: [],
};

describe("HK-19.1 expression history input", () => {
  test("rejects a flag that is not a boolean, or whose getter throws, at registration", () => {
    for (const acceptsExpression of ["yes", 1, null, {}]) {
      expect(() => createHk191TestAdapter({ acceptsExpression })).toThrow(
        "acceptsExpression must be a boolean",
      );
    }
    expect(() =>
      toInternalVcsAdapter({
        id: "getter",
        name: "Getter",
        detect: () => null,
        history: {
          open: () => ({ read: async () => ({ commits: [], done: true }), close() {} }),
          planReview: () => ({ kind: "revision-show", revisionId: "a" }),
          get acceptsExpression(): boolean {
            throw new Error("flag getter failed");
          },
        },
      }),
    ).toThrow("flag getter failed");
  });

  test("reads the flag once: flipping it later still gates open, watchSignature and watchPlan", async () => {
    for (const registered of [true, false]) {
      const created = createHk191TestAdapter({ acceptsExpression: registered });
      created.raw.acceptsExpression = !registered;
      const outcomes = await runHk191Wrappers(created, { kind: "expression", expression: "@" });
      expect(outcomes).toEqual(
        registered ? ["ok", "ok", "ok"] : ["rejected", "rejected", "rejected"],
      );
      expect(hk191CallCounts(created.calls)).toEqual(registered ? [1, 1, 1] : [0, 0, 0]);
      expect(created.history.acceptsExpression).toBe(registered ? true : undefined);
    }
  });

  test("passes expression input to a flagged provider as a snapshot in all three wrappers", async () => {
    const created = createHk191TestAdapter({ acceptsExpression: true });
    const input = { kind: "expression", expression: "trunk()..@", maxCount: 5 } as const;
    expect(await runHk191Wrappers(created, input)).toEqual(["ok", "ok", "ok"]);
    for (const received of [
      created.calls.open,
      created.calls.watchSignature,
      created.calls.watchPlan,
    ]) {
      expect(received).toEqual([input]);
      expect(received[0]).not.toBe(input);
    }
  });

  test("does not expose the flag on a provider that omitted it or set it false", () => {
    expect(createHk191TestAdapter().history.acceptsExpression).toBeUndefined();
    expect(createHk191TestAdapter({ acceptsExpression: false }).history.acceptsExpression).toBe(
      undefined,
    );
  });

  test("refuses expression input for a provider without the flag in all three wrappers", async () => {
    for (const acceptsExpression of [undefined, false]) {
      const created = createHk191TestAdapter({ acceptsExpression });
      const outcomes = await runHk191Wrappers(created, { kind: "expression", expression: "@" });
      expect(outcomes).toEqual(["rejected", "rejected", "rejected"]);
      expect(hk191CallCounts(created.calls)).toEqual([0, 0, 0]);
      await expect(
        created.history.open({ kind: "expression", expression: "@" }, hk191Context),
      ).rejects.toThrow("does not accept expression history input");
    }
  });

  test("rejects an untagged, wrongly tagged, falsy-tagged or mixed input before dispatch", async () => {
    const created = createHk191TestAdapter({ acceptsExpression: true });
    const bad: unknown[] = [
      { expression: "@" },
      { kind: "other", expression: "@" },
      { kind: "history" },
      ...[null, "", 0, false].map((kind) => ({ kind, expression: "@" })),
      // The kind rule alone, with no expression field to give the input away.
      ...[null, "", 0, false, "other", "history"].map((kind) => ({ kind, revision: "main" })),
      ...(
        ["revision", "all", "firstParent", "author", "grep", "since", "until", "pathspecs"] as const
      ).map((key) => ({
        kind: "expression",
        expression: "@",
        [key]: key === "all" || key === "firstParent" ? true : key === "pathspecs" ? ["a"] : "x",
      })),
    ];
    for (const input of bad) {
      expect(await runHk191Wrappers(created, input)).toEqual(["rejected", "rejected", "rejected"]);
    }
    expect(hk191CallCounts(created.calls)).toEqual([0, 0, 0]);
  });

  test("rejects a missing, non-string, blank, over-long or control-carrying expression", async () => {
    const created = createHk191TestAdapter({ acceptsExpression: true });
    const bad: unknown[] = [
      undefined,
      42,
      "",
      "   ",
      "x".repeat(65_537),
      " ".repeat(65_537),
      "a\nb",
      "a\rb",
      "a\u0000b",
      "a\u001b[31mb",
      "a\tb",
      "a\u0001b",
      "a\u001fb",
      "a\u007fb",
      "a\u0080b",
      "a\u0085b",
      "a\u009fb",
      "a\u2028b",
      "a\u2029b",
      "\u2028@",
      "@\t",
    ];
    for (const expression of bad) {
      expect(await runHk191Wrappers(created, { kind: "expression", expression })).toEqual([
        "rejected",
        "rejected",
        "rejected",
      ]);
    }
    expect(hk191CallCounts(created.calls)).toEqual([0, 0, 0]);
    await expect(
      created.history.open({ kind: "expression", expression: " ".repeat(65_537) }, hk191Context),
    ).rejects.toThrow("at most 65536 UTF-16 units");
    await created.history.open(
      { kind: "expression", expression: "x".repeat(65_536) },
      hk191Context,
    );
    await created.history.open({ kind: "expression", expression: " 'a\\nb' & @ " }, hk191Context);
    expect(created.calls.open).toHaveLength(2);
  });

  test("rejects a maxCount on expression input that is not a non-negative safe integer", async () => {
    const created = createHk191TestAdapter({ acceptsExpression: true });
    for (const maxCount of ["5", -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, null]) {
      expect(
        await runHk191Wrappers(created, { kind: "expression", expression: "@", maxCount }),
      ).toEqual(["rejected", "rejected", "rejected"]);
    }
    expect(hk191CallCounts(created.calls)).toEqual([0, 0, 0]);
    for (const maxCount of [0, 1, 256]) {
      await created.history.open({ kind: "expression", expression: "@", maxCount }, hk191Context);
    }
    expect(created.calls.open).toEqual(
      [0, 1, 256].map((maxCount) => ({ kind: "expression", expression: "@", maxCount })),
    );

    // Legacy maxCount keeps today's handling: it reaches the provider unchanged.
    const legacy = createHk191TestAdapter({ acceptsExpression: true });
    for (const maxCount of [-1, "5"]) {
      await legacy.history.open({ maxCount } as never, hk191Context);
    }
    expect(legacy.calls.open).toEqual([{ maxCount: -1 }, { maxCount: "5" }]);
  });

  test("forwards the trimmed expression and compares the echo against it", async () => {
    const created = createHk191TestAdapter({ acceptsExpression: true });
    const input = { kind: "expression", expression: "  @  " };
    expect(await runHk191Wrappers(created, input)).toEqual(["ok", "ok", "ok"]);
    for (const received of [
      created.calls.open,
      created.calls.watchSignature,
      created.calls.watchPlan,
    ]) {
      expect(received).toEqual([{ kind: "expression", expression: "@" }]);
    }
    const source = await created.history.open(input as never, hk191Context);
    expect(source.expression).toBe("@");

    const padded = createHk191TestAdapter({
      acceptsExpression: true,
      source: { expression: "  @  " },
    });
    await expect(padded.history.open(input as never, hk191Context)).rejects.toThrow(
      "must echo the exact expression",
    );
  });

  test("rebuilds legacy input with every defined field and a copied pathspecs array", async () => {
    for (const acceptsExpression of [undefined, true]) {
      const created = createHk191TestAdapter({ acceptsExpression });
      const pathspecs = ["src"];
      const full = {
        revision: "main",
        all: true,
        firstParent: true,
        maxCount: 3,
        author: "ada",
        grep: "fix",
        since: "1 week ago",
        until: "yesterday",
        pathspecs,
      };
      await created.history.open(full, hk191Context);
      await created.history.open({}, hk191Context);
      await created.history.open({ kind: undefined, author: undefined, maxCount: 0 }, hk191Context);
      created.history.watchPlan!(full, hk191Context);
      await created.history.watchSignature!(full, hk191Context);
      expect(created.calls.open[0]).toEqual(full);
      expect((created.calls.open[0] as { pathspecs: string[] }).pathspecs).not.toBe(pathspecs);
      expect(created.calls.open[1]).toEqual({});
      expect(created.calls.open[2]).toEqual({ maxCount: 0 });
      // A key whose value is undefined is absent, and so are kind and expression.
      expect(Object.keys(created.calls.open[2] as object)).toEqual(["maxCount"]);
      expect(Object.keys(created.calls.open[1] as object)).toEqual([]);
      expect(Object.keys(created.calls.open[0] as object).sort()).toEqual(Object.keys(full).sort());
      for (const received of [created.calls.watchPlan[0], created.calls.watchSignature[0]]) {
        expect(received).toEqual(full);
        expect(received).not.toBe(full);
        expect((received as { pathspecs: string[] }).pathspecs).not.toBe(pathspecs);
      }
    }
  });

  test("reads a caller's input once: a kind that turns into expression after the first read never dispatches as one", async () => {
    const created = createHk191TestAdapter();
    const makeInput = () => {
      let reads = 0;
      return {
        get kind() {
          reads += 1;
          return reads === 1 ? undefined : "expression";
        },
        expression: undefined,
        revision: "main",
        reads: () => reads,
      };
    };
    const inputs = [makeInput(), makeInput(), makeInput()];
    await created.history.open(inputs[0] as never, hk191Context);
    await created.history.watchSignature!(inputs[1] as never, hk191Context);
    created.history.watchPlan!(inputs[2] as never, hk191Context);
    expect(inputs.map((input) => input.reads())).toEqual([1, 1, 1]);
    for (const received of [
      created.calls.open,
      created.calls.watchSignature,
      created.calls.watchPlan,
    ]) {
      expect(received).toEqual([{ revision: "main" }]);
    }
  });

  test("closes and rejects an expression source whose echo is missing or differs", async () => {
    for (const echo of [undefined, "@ ", " @", "@-", 42]) {
      let closed = 0;
      const { history } = createHk191TestAdapter({
        acceptsExpression: true,
        source: {
          expression: echo,
          close() {
            closed++;
          },
        },
      });
      await expect(
        history.open({ kind: "expression", expression: "@" }, hk191Context),
      ).rejects.toThrow("must echo the exact expression");
      expect(closed).toBe(1);
    }
    let closed = 0;
    const { history } = createHk191TestAdapter({
      acceptsExpression: true,
      source: {
        get expression(): string {
          throw new Error("echo getter failed");
        },
        close() {
          closed++;
        },
      },
    });
    await expect(
      history.open({ kind: "expression", expression: "@" }, hk191Context),
    ).rejects.toThrow("must echo the exact expression");
    expect(closed).toBe(1);
  });

  test("exposes the echoed expression of an expression source", async () => {
    const { history } = createHk191TestAdapter({
      acceptsExpression: true,
      source: { expression: "trunk()..@" },
    });
    const source = await history.open(
      { kind: "expression", expression: "trunk()..@" },
      hk191Context,
    );
    expect(source.expression).toBe("trunk()..@");
  });

  test("ignores expression scope but retains and validates real omitted parents", async () => {
    const cutoffCommit = {
      ...hk191Commit,
      graphParentRevisionIds: [],
      graphCutoffParentRevisionIds: ["p"],
    };
    const scoped = (scope: unknown) => ({
      scope,
      read: async () => ({ commits: [cutoffCommit], done: true }),
    });

    for (const scope of [
      { kind: "bounded", boundaryRevisionId: "boundary" },
      { kind: "wrong" },
      null,
    ]) {
      const { history } = createHk191TestAdapter({
        acceptsExpression: true,
        source: scoped(scope),
      });
      const source = await history.open({ kind: "expression", expression: "@" }, hk191Context);
      expect(source.scope).toBeUndefined();
      expect("scope" in source).toBe(false);
      const page = await source.read({ limit: 5 });
      expect(page.commits).toHaveLength(1);
      expect(page.commits[0]!.graphCutoffParentRevisionIds).toEqual(["p"]);
    }

    let scopeReads = 0;
    const { history: throwing } = createHk191TestAdapter({
      acceptsExpression: true,
      source: {
        get scope(): unknown {
          scopeReads++;
          throw new Error("scope getter failed");
        },
        read: async () => ({
          commits: [{ ...cutoffCommit, graphCutoffParentRevisionIds: "not-an-array" }],
          done: true,
        }),
      },
    });
    const ignoring = await throwing.open({ kind: "expression", expression: "@" }, hk191Context);
    await expect(ignoring.read({ limit: 5 })).rejects.toThrow("cutoff parents must be an array");
    expect(scopeReads).toBe(0);

    // Omission facts are validated even for expression sources.
    let cutoffReads = 0;
    const accessorCommit = {
      ...hk191Commit,
      get graphCutoffParentRevisionIds(): string[] {
        cutoffReads++;
        throw new Error("cutoff getter failed");
      },
    };
    const { history: guarded } = createHk191TestAdapter({
      acceptsExpression: true,
      source: { read: async () => ({ commits: [accessorCommit], done: true }) },
    });
    const guardedSource = await guarded.open({ kind: "expression", expression: "@" }, hk191Context);
    await expect(guardedSource.read({ limit: 5 })).rejects.toThrow("cutoff getter failed");
    expect(cutoffReads).toBe(1);

    const legacy = createHk191TestAdapter({
      acceptsExpression: true,
      source: scoped({ kind: "bounded", boundaryRevisionId: "boundary" }),
    });
    const legacySource = await legacy.history.open({}, hk191Context);
    expect(legacySource.scope).toEqual({ kind: "bounded", boundaryRevisionId: "boundary" });
    expect(
      (await legacySource.read({ limit: 5 })).commits[0]?.graphCutoffParentRevisionIds,
    ).toEqual(["p"]);
  });

  test("keeps a non-blank legacy expression as given and drops a blank or invalid one without closing the source", async () => {
    const keep = createHk191TestAdapter({ source: { expression: "all()" } });
    expect((await keep.history.open({}, hk191Context)).expression).toBe("all()");
    const padded = createHk191TestAdapter({ source: { expression: "  all()  " } });
    expect((await padded.history.open({}, hk191Context)).expression).toBe("  all()  ");

    const droppedValues: unknown[] = [
      42,
      null,
      "",
      "   ",
      "x".repeat(65_537),
      "a\nb",
      "a\u0000b",
      "a\u001b[0m",
    ];
    for (const expression of droppedValues) {
      let closed = 0;
      const { history } = createHk191TestAdapter({
        source: {
          expression,
          read: async () => ({ commits: [hk191Commit], done: true }),
          close() {
            closed++;
          },
        },
      });
      const source = await history.open({}, hk191Context);
      expect(source.expression).toBeUndefined();
      expect("expression" in source).toBe(false);
      expect((await source.read({ limit: 1 })).commits.map((entry) => entry.revisionId)).toEqual([
        "a",
      ]);
      expect(closed).toBe(1);
    }

    let closed = 0;
    const { history } = createHk191TestAdapter({
      source: {
        get expression(): string {
          throw new Error("expression getter failed");
        },
        read: async () => ({ commits: [hk191Commit], done: true }),
        close() {
          closed++;
        },
      },
    });
    const source = await history.open({}, hk191Context);
    expect(source.expression).toBeUndefined();
    expect((await source.read({ limit: 1 })).commits).toHaveLength(1);
    expect(closed).toBe(1);
  });

  test("opens a legacy source that omits the expression as before", async () => {
    const { history } = createHk191TestAdapter();
    const source = await history.open({ revision: "main" }, hk191Context);
    expect(source.expression).toBeUndefined();
  });

  test("needs only the flag: no completion capability is read at registration or dispatch", async () => {
    let queryEditorReads = 0;
    const history = {
      acceptsExpression: true,
      open: (input: { expression?: string }) => ({
        expression: input.expression,
        read: async () => ({ commits: [], done: true }),
        close() {},
      }),
      planReview: () => ({ kind: "revision-show", revisionId: "a" }),
      watchSignature: () => "signature",
      watchPlan: () => ({ coverage: "poll-only", targets: [] }),
      get queryEditor() {
        queryEditorReads++;
        return {};
      },
    };
    const adapter = toInternalVcsAdapter({
      id: "flag-only",
      name: "Flag only",
      detect: () => null,
      history: history as never,
    });
    const input = { kind: "expression", expression: "@" } as const;
    expect((await adapter.history!.open(input, hk191Context)).expression).toBe("@");
    await adapter.history!.watchSignature!(input, hk191Context);
    adapter.history!.watchPlan!(input, hk191Context);
    expect(queryEditorReads).toBe(0);
  });
});

describe("HK-98 native history graph", () => {
  const baseCommit = {
    revisionId: "1".repeat(40),
    displayId: "11111111",
    parentRevisionIds: [],
    decorations: [],
    subject: "Test subject",
    authorName: "Author",
    authoredAt: "2026-01-01T00:00:00Z",
  };

  test("validates nativeGraph fragment shape, boundaries, and character budgets", async () => {
    let commitToReturn: any = {
      ...baseCommit,
      nativeGraph: {
        body: ["@  ", "│  ", "│  "],
        after: ["~  "],
      },
    };

    const history = {
      open: () => ({
        graphStyle: "native" as const,
        read: async () => ({ commits: [commitToReturn], done: true }),
        close() {},
      }),
      planReview: () => ({ kind: "revision-show" as const, revisionId: baseCommit.revisionId }),
    };
    const adapter = toInternalVcsAdapter({
      id: "native-graph-vcs",
      name: "Native Graph VCS",
      detect: () => null,
      history: history as never,
    });

    const source = await adapter.history!.open({}, hk191Context);
    const page = await source.read({ limit: 10 });
    expect(page.commits[0]!.nativeGraph).toEqual({
      body: ["@  ", "│  ", "│  "],
      after: ["~  "],
    });

    // Body length must be exactly 3
    commitToReturn = {
      ...baseCommit,
      nativeGraph: { body: ["@  ", "│  "], after: [] },
    };
    const source2 = await adapter.history!.open({}, hk191Context);
    await expect(source2.read({ limit: 10 })).rejects.toThrow(
      "nativeGraph body must be an array of three lines",
    );

    // After row limit (max 128)
    commitToReturn = {
      ...baseCommit,
      nativeGraph: { body: ["@  ", "│  ", "│  "], after: Array.from({ length: 129 }, () => "│  ") },
    };
    const source3 = await adapter.history!.open({}, hk191Context);
    await expect(source3.read({ limit: 10 })).rejects.toThrow("more values than allowed");

    // Line code units limit (max 4096)
    commitToReturn = {
      ...baseCommit,
      nativeGraph: { body: ["a".repeat(4097), "│  ", "│  "], after: [] },
    };
    const source4 = await adapter.history!.open({}, hk191Context);
    await expect(source4.read({ limit: 10 })).rejects.toThrow("exceeds line limit");

    // Unsafe control characters
    commitToReturn = {
      ...baseCommit,
      nativeGraph: { body: ["@ \x07", "│  ", "│  "], after: [] },
    };
    const source5 = await adapter.history!.open({}, hk191Context);
    await expect(source5.read({ limit: 10 })).rejects.toThrow("contains unsafe control characters");
  });

  test("enforces nativeGraph presence on native source and absence on default source", async () => {
    let style: "native" | "default" = "native";
    let commitWithGraph: any = {
      ...baseCommit,
      nativeGraph: { body: ["@  ", "│  ", "│  "], after: [] },
    };

    const history = {
      open: () => ({
        get graphStyle() {
          return style;
        },
        read: async () => ({ commits: [commitWithGraph], done: true }),
        close() {},
      }),
      planReview: () => ({ kind: "revision-show" as const, revisionId: baseCommit.revisionId }),
    };
    const adapter = toInternalVcsAdapter({
      id: "graph-vcs",
      name: "Graph VCS",
      detect: () => null,
      history: history as never,
    });

    // Native source with missing nativeGraph rejects
    commitWithGraph = { ...baseCommit };
    style = "native";
    const sourceNative = await adapter.history!.open({}, hk191Context);
    await expect(sourceNative.read({ limit: 10 })).rejects.toThrow("without nativeGraph fragment");

    // Default source with nativeGraph rejects
    commitWithGraph = {
      ...baseCommit,
      nativeGraph: { body: ["@  ", "│  ", "│  "], after: [] },
    };
    style = "default";
    const sourceDefault = await adapter.history!.open({}, hk191Context);
    await expect(sourceDefault.read({ limit: 10 })).rejects.toThrow(
      "with unexpected nativeGraph fragment",
    );
  });

  test("lists files after the last page has closed the source, and no longer once history closed it", async () => {
    let closed = 0;
    const { history } = createHk191TestAdapter({
      source: {
        close: () => void (closed += 1),
        async readChangedFiles(ids: string[], options: { limitPerRevision: number }) {
          expect(options.limitPerRevision).toBe(2);
          return ids.slice(0, 1).map((revisionId) => ({
            revisionId,
            total: 3,
            files: [
              { path: "new.ts", previousPath: "old.ts", changeType: "rename-changed" },
              { path: "b.ts", changeType: "change", hasConflict: true, note: "dropped" },
            ],
            inheritedConflicts: { total: 4, paths: ["c.ts"] },
          }));
        },
      },
    });
    const source = await history.open({}, hk191Context);
    await source.read({ limit: 5 });
    expect(closed).toBe(1);
    expect(await source.readChangedFiles!(["a", "gone"], { limitPerRevision: 2 })).toEqual([
      {
        revisionId: "a",
        total: 3,
        files: [
          { path: "new.ts", previousPath: "old.ts", changeType: "rename-changed" },
          { path: "b.ts", changeType: "change", hasConflict: true },
        ],
        conflictTotal: 1,
        inheritedConflicts: { total: 4, paths: ["c.ts"] },
      },
    ]);
    await source.close();
    await expect(source.readChangedFiles!(["a"], { limitPerRevision: 2 })).rejects.toThrow(
      "closed history source",
    );
  });

  test("holds a file list to the limit Hunk asked with", async () => {
    const { history } = createHk191TestAdapter({
      source: {
        async readChangedFiles(ids: string[], options: { limitPerRevision: number }) {
          options.limitPerRevision = 1_000_000;
          const files = Array.from({ length: 500 }, (_, index) => ({
            path: `${index}.ts`,
            changeType: "change",
          }));
          return [{ revisionId: ids[0], total: 500, files }];
        },
      },
    });
    const source = await history.open({}, hk191Context);
    const options = { limitPerRevision: 2 };
    await expect(source.readChangedFiles!(["a"], options)).rejects.toThrow(
      "more values than allowed",
    );
    expect(options.limitPerRevision).toBe(2);
    for (const limitPerRevision of [0, -1, 1.5, Number.NaN])
      await expect(source.readChangedFiles!(["a"], { limitPerRevision })).rejects.toThrow(
        "positive integer limit",
      );
  });

  test("leaves the file list out for a provider without one, and refuses one that isn't a function", async () => {
    const without = createHk191TestAdapter({ source: {} });
    expect("readChangedFiles" in (await without.history.open({}, hk191Context))).toBe(false);
    const wrong = createHk191TestAdapter({ source: { readChangedFiles: ["a.ts"] } });
    await expect(wrong.history.open({}, hk191Context)).rejects.toThrow("must be a function");
  });

  test("refuses file lists it can't draw or count", async () => {
    const file = { path: "a.ts", changeType: "change" };
    const list = { revisionId: "a", total: 1, files: [file] };
    let answer: unknown;
    const { history } = createHk191TestAdapter({
      source: { readChangedFiles: async () => answer },
    });
    const source = await history.open({}, hk191Context);
    for (const [wrong, reason] of [
      ["a.ts", "must be an array"],
      [[null], "must be objects"],
      [[{ ...list, revisionId: "other" }], "each requested revision at most once"],
      [[{ ...list, total: 0 }], "total must count every file"],
      [[{ ...list, total: 1.5 }], "total must count every file"],
      [[{ ...list, files: [file, file, file], total: 3 }], "more values than allowed"],
      [[{ ...list, files: [{ ...file, path: "" }] }], "path must be a non-empty string"],
      [[{ ...list, files: [{ ...file, changeType: "moved" }] }], "changeType must be one"],
      [[{ ...list, files: [{ ...file, hasConflict: "yes" }] }], "hasConflict must be a boolean"],
      [
        [{ ...list, files: [{ ...file, hasConflict: true }], conflictTotal: 0 }],
        "conflictTotal must count every file",
      ],
      [[{ ...list, total: 2, conflictTotal: 999 }], "must not count more files than there are"],
      [[{ ...list, inheritedConflicts: { total: 0, paths: ["b.ts"] } }], "must count every file"],
      [[{ ...list, inheritedConflicts: ["b.ts"] }], "must be an object"],
    ] as const) {
      answer = wrong;
      await expect(source.readChangedFiles!(["a"], { limitPerRevision: 2 })).rejects.toThrow(
        reason,
      );
    }
    answer = [list, list];
    await expect(source.readChangedFiles!(["a", "b"], { limitPerRevision: 2 })).rejects.toThrow(
      "each requested revision at most once",
    );
    // A bad list doesn't end the history it belongs to. A file may be named with a space alone.
    answer = [{ ...list, files: [{ ...file, path: " " }] }];
    expect(await source.readChangedFiles!(["a"], { limitPerRevision: 2 })).toHaveLength(1);
  });

  test("validates openGraph reopener and closes mismatched candidate once", async () => {
    let candidateClosed = 0;
    let candidateToReturn: any = {
      graphStyle: "native",
      graphSnapshotId: "snap-123",
      read: async () => ({ commits: [], done: true }),
      close: async () => {
        candidateClosed++;
      },
    };

    const sourceObject = {
      graphStyle: "default" as const,
      graphSnapshotId: "snap-123",
      openGraph: async (_requestedStyle: string) => {
        return candidateToReturn;
      },
      read: async () => ({ commits: [], done: true }),
      close() {},
    };

    const adapter = toInternalVcsAdapter({
      id: "reopener-vcs",
      name: "Reopener VCS",
      detect: () => null,
      history: {
        open: () => sourceObject,
        planReview: () => ({ kind: "revision-show" as const, revisionId: "a" }),
      } as never,
    });

    const source = await adapter.history!.open({}, hk191Context);
    expect(source.graphStyle).toBe("default");
    expect(source.graphSnapshotId).toBe("snap-123");
    expect(typeof source.openGraph).toBe("function");

    // Success case
    const nativeSource = await source.openGraph!("native", {});
    expect(nativeSource.graphStyle).toBe("native");
    expect(nativeSource.graphSnapshotId).toBe("snap-123");

    // Mismatched snapshotId rejects and closes candidate once
    candidateClosed = 0;
    candidateToReturn = {
      ...candidateToReturn,
      graphSnapshotId: "snap-different",
    };
    await expect(source.openGraph!("native", {})).rejects.toThrow("graphSnapshotId did not match");
    expect(candidateClosed).toBe(1);

    // Mismatched graphStyle rejects and closes candidate once
    candidateClosed = 0;
    candidateToReturn = {
      ...candidateToReturn,
      graphSnapshotId: "snap-123",
      graphStyle: "default",
    };
    await expect(source.openGraph!("native", {})).rejects.toThrow(
      "graphStyle did not match requested style",
    );
    expect(candidateClosed).toBe(1);
  });
});

describe("native graph boundary regressions", () => {
  /** Normalize real extension sources before testing capability lifetime or attestation. */
  function createTestGraphAdapter(source: unknown) {
    return toInternalVcsAdapter({
      id: "native-boundary",
      name: "Native boundary",
      detect: () => null,
      history: {
        open: () => source,
        planReview: () => ({ kind: "revision-show", revisionId: "c1" }),
      } as never,
    }).history!;
  }
  test("EOF releases resources once but preserves reopening until explicit disposal", async () => {
    let closes = 0;
    let opens = 0;
    const raw = {
      graphStyle: "default",
      graphSnapshotId: "snapshot",
      read: async () => ({ commits: [], done: true }),
      close: () => {
        closes++;
      },
      openGraph: async () => {
        opens++;
        return {
          graphStyle: "native",
          graphSnapshotId: "snapshot",
          read: async () => ({ commits: [], done: true }),
          close() {},
        };
      },
    };
    const source = await createTestGraphAdapter(raw).open({}, hk191Context);
    await source.read({ limit: 1 });
    const native = await source.openGraph!("native");
    await native.close();
    expect(opens).toBe(1);
    expect(closes).toBe(1);
    await source.close();
    expect(closes).toBe(1);
    await expect(source.openGraph!("native")).rejects.toThrow("closed");
  });
  test("normalizes attested getters once before matching the immutable snapshot", async () => {
    for (const field of ["graphStyle", "graphSnapshotId", "expression", "scope"] as const) {
      let reads = 0;
      const values = {
        graphStyle: "native",
        graphSnapshotId: "snapshot",
        expression: "@",
        scope: { kind: "bounded" as const, boundaryRevisionId: "base" },
      };
      const candidate = { ...values, read: async () => ({ commits: [], done: true }), close() {} };
      Object.defineProperty(candidate, field, {
        get() {
          reads++;
          return reads === 1
            ? values[field]
            : field === "scope"
              ? { kind: "fallback", reason: "missing" }
              : "changed";
        },
      });
      const raw = {
        ...values,
        graphStyle: "default",
        read: async () => ({ commits: [], done: true }),
        close() {},
        openGraph: async () => candidate,
      };
      const source = await createTestGraphAdapter(raw).open({}, hk191Context);
      const next = await source.openGraph!("native");
      expect(reads).toBe(1);
      expect(next[field]).toEqual(values[field]);
      await next.close();
      await source.close();
    }
  });
  test("rejects every independent replacement mismatch and closes it once", async () => {
    for (const mismatch of [
      { graphStyle: "default" },
      { graphSnapshotId: "wrong" },
      { graphSnapshotId: undefined },
      { expression: "wrong" },
      { scope: { kind: "fallback", reason: "missing" } },
    ]) {
      let closes = 0;
      const candidate = {
        graphStyle: "native",
        graphSnapshotId: "snapshot",
        expression: "@",
        scope: { kind: "bounded", boundaryRevisionId: "base" },
        ...mismatch,
        read: async () => ({ commits: [], done: true }),
        close() {
          closes++;
        },
      };
      const source = await createTestGraphAdapter({
        graphStyle: "default",
        graphSnapshotId: "snapshot",
        expression: "@",
        scope: { kind: "bounded", boundaryRevisionId: "base" },
        read: async () => ({ commits: [], done: true }),
        close() {},
        openGraph: async () => candidate,
      }).open({}, hk191Context);
      await expect(source.openGraph!("native")).rejects.toThrow();
      expect(closes).toBe(1);
      await source.close();
    }
  });
  test.each([
    { label: "style", mismatch: { graphStyle: "default" }, expected: "graphStyle did not match" },
    {
      label: "snapshot",
      mismatch: { graphSnapshotId: "wrong" },
      expected: "graphSnapshotId did not match",
    },
    {
      label: "expression",
      mismatch: { expression: "wrong" },
      expected: "expression did not match",
    },
    {
      label: "scope",
      mismatch: { scope: { kind: "bounded", boundaryRevisionId: "other" } },
      expected: "scope did not match",
    },
    { label: "inactive", mismatch: {}, expected: "History graph request is no longer active" },
  ])(
    "HK-94.4 preserves graph $label rejection when candidate cleanup rejects",
    async ({ label, mismatch, expected }) => {
      let candidateCloses = 0;
      const abort = new AbortController();
      const candidate = {
        graphStyle: "native",
        graphSnapshotId: "snapshot",
        expression: "@",
        scope: { kind: "bounded", boundaryRevisionId: "base" },
        ...mismatch,
        read: async () => ({ commits: [], done: true }),
        close() {
          candidateCloses++;
          throw new Error("Secondary candidate cleanup failure.");
        },
      };
      const source = await createTestGraphAdapter({
        graphStyle: "default",
        graphSnapshotId: "snapshot",
        expression: "@",
        scope: { kind: "bounded", boundaryRevisionId: "base" },
        read: async () => ({ commits: [], done: true }),
        close() {},
        openGraph: async () => {
          if (label === "inactive") abort.abort();
          return candidate;
        },
      }).open({}, hk191Context);
      try {
        await expect(source.openGraph!("native", { signal: abort.signal })).rejects.toThrow(
          expected,
        );
        expect(candidateCloses).toBe(1);
      } finally {
        await source.close();
      }
    },
  );

  test("rejects physical line breaks/tabs/C1/Unicode separators in every graph position", async () => {
    for (const control of ["\n", "\r", "\t", "\u0085", "\u2028", "\u2029", "\x1b"])
      for (const position of ["body", "after"]) {
        const graph = { body: ["@", "|", "|"] as [string, string, string], after: [] as string[] };
        if (position === "body") graph.body[1] = control;
        else graph.after = [control];
        const source = await createTestGraphAdapter({
          graphStyle: "native",
          read: async () => ({
            commits: [
              {
                revisionId: "c1",
                displayId: "c1",
                parentRevisionIds: [],
                subject: "subject",
                authorName: "Ada",
                authoredAt: "2026-01-01T00:00:00Z",
                decorations: [],
                nativeGraph: graph,
              },
            ],
            done: true,
          }),
          close() {},
        }).open({}, hk191Context);
        await expect(source.read({ limit: 1 })).rejects.toThrow("unsafe control");
        await source.close();
      }
  });
});

test("native source explicit close joins pending EOF cleanup and raw close runs once", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let closes = 0;
  const history = toInternalVcsAdapter({
    id: "joining-close",
    name: "Joining close",
    detect: () => null,
    history: {
      open: () => ({
        graphStyle: "default",
        graphSnapshotId: "snapshot",
        read: async () => ({ commits: [], done: true }),
        close: async () => {
          closes++;
          await gate;
        },
      }),
      planReview: () => ({ kind: "revision-show", revisionId: "c1" }),
    } as never,
  }).history!;
  const source = await history.open({}, hk191Context);
  const reading = source.read({ limit: 1 });
  await Bun.sleep(0);
  let finished = false;
  const closing = source.close().then(() => {
    finished = true;
  });
  await Bun.sleep(0);
  expect(closes).toBe(1);
  expect(finished).toBeFalse();
  release();
  await Promise.all([reading, closing]);
  expect(finished).toBeTrue();
  expect(closes).toBe(1);
});

test("malformed graph attestation accessors still close the captured source once", async () => {
  let closes = 0;
  const raw = {
    read: async () => ({ commits: [], done: true }),
    close: () => {
      closes++;
    },
    get graphSnapshotId() {
      throw Error("invalid accessor");
    },
  };
  const history = toInternalVcsAdapter({
    id: "bad-accessor",
    name: "Bad accessor",
    detect: () => null,
    history: {
      open: () => raw,
      planReview: () => ({ kind: "revision-show", revisionId: "c1" }),
    } as never,
  }).history!;
  await expect(history.open({}, hk191Context)).rejects.toThrow("invalid accessor");
  expect(closes).toBe(1);
});

test("API 35 snapshots optional description reader methods with their receiver and safe failures", async () => {
  let captures = 0;
  let changed = false;
  const reader = {
    marker: "original-reader",
    get read() {
      captures++;
      return async function (this: { marker: string }) {
        expect(this.marker).toBe("original-reader");
        if (changed) throw new Error("private-description-payload");
        return { kind: "cancelled" } as never;
      };
    },
    settle: async () => {
      throw new Error("private-description-payload");
    },
    dispose: async () => {
      throw new Error("private-description-payload");
    },
  };
  const adapter = toInternalVcsAdapter({
    id: "description-api-test",
    name: "Test",
    detect: () => null,
    mutations: {
      descriptions: reader,
      availability: async () => ({ kind: "unsupported", reason: "test" }),
      prepare: async () => {
        throw new Error("private-description-payload");
      },
      apply: async () => {
        throw new Error("private-description-payload");
      },
      dispose: () => undefined,
    },
  });
  expect(captures).toBe(1);
  const descriptions = adapter.mutations!.descriptions!;
  changed = true;
  await expect(
    descriptions.read({ revisionId: "id" }, { cwd: "/repo", readId: "read" }),
  ).rejects.toThrow("could not be completed safely");
  await expect(descriptions.settle("read", { cwd: "/repo" })).rejects.toThrow(
    "could not be completed safely",
  );
  await expect(descriptions.dispose("observation")).rejects.toThrow(
    "could not be completed safely",
  );
  expect(captures).toBe(1);
});

test("API 35 keeps description readers optional and rejects partial readers at registration", () => {
  const mutations = {
    availability: async () => ({ kind: "unsupported" as const, reason: "test" }),
    prepare: async () => ({ kind: "cancelled" as const }),
    apply: async () => ({ kind: "not-run" as const, reason: "cancelled" as const }),
    dispose: () => undefined,
  };
  const adapter = toInternalVcsAdapter({
    id: "legacy-mutations",
    name: "Test",
    detect: () => null,
    mutations,
  });
  expect(adapter.mutations!.descriptions).toBeUndefined();
  expect(() =>
    toInternalVcsAdapter({
      id: "partial-reader",
      name: "Test",
      detect: () => null,
      mutations: { ...mutations, descriptions: { read: () => undefined } as never },
    }),
  ).toThrow("read(), settle() and dispose()");
});
