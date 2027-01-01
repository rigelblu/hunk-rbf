import { describe, expect, test } from "bun:test";
import type { KeyEvent } from "@opentui/core";
import type { LogSnapshot } from "./controller";
import { dispatchAppCommand } from "../lib/appCommands";
import type { HistoryOperationSnapshot } from "./historyOperationTypes";
import { resolveCommandKeys } from "../lib/keymap";
import {
  buildHistoryCommands,
  buildHistoryHelpSections,
  historyCommand,
  historyCommandKeyDefaults,
  isHistoryCommandEnabled,
  type HistoryCommandHandlers,
  type HistoryCommandId,
} from "./commands";

const key = (name: string, sequence = name, ctrl = false, shift = false) =>
  ({ name, sequence, ctrl, shift, preventDefault() {}, stopPropagation() {} }) as KeyEvent;

const snapshot = (parents: string[] = []): LogSnapshot => ({
  rows: [
    {
      commit: {
        revisionId: "commit",
        displayId: "commit",
        parentRevisionIds: parents,
        subject: "subject",
        authorName: "Ada",
        authoredAt: "2026-01-01T00:00:00Z",
        decorations: [],
      },
      lane: 0,
      lanesBefore: [],
      lanesAfter: [],
      cells: [],
      parentLanes: [],
      convergences: [],
    },
  ],
  marks: [],
  markStatus: "ready",
  selected: 0,
  selectionAnchor: null,
  visualSelectionActive: false,
  top: 0,
  entryScroll: 0,
  search: "",
  historyDone: true,
  loading: false,
  notice: "",
  presentation: {
    graph: true,
    unicode: true,
    author: true,
    date: true,
    decorations: true,
  },
});

const noopHandlers = Object.fromEntries(
  historyCommandKeyDefaults().map(({ id }) => [id, () => {}]),
) as unknown as HistoryCommandHandlers;

test("Split stays enabled while active help exposes only captured action controls", () => {
  expect(
    isHistoryCommandEnabled("hunk.history.splitRevision", {
      ...snapshot(),
      stagingGraph: true,
      sourceTransitionPending: true,
    }),
  ).toBe(true);
  const { keys } = resolveCommandKeys({
    defaults: historyCommandKeyDefaults(),
    userBindings: { "hunk.history.splitRevision": "ctrl+s" },
  });
  const commands = buildHistoryCommands({
    getSnapshot: snapshot,
    handlers: noopHandlers,
    resolvedKeys: keys,
  });
  expect(
    buildHistoryHelpSections(commands, { phase: "confirmation", operation: "split" }).flatMap(
      (section) => section.rows,
    ),
  ).toContainEqual({ keys: "Enter", description: "split the ready captured revision" });
});

/** Return the first canonical command matched by one synthetic terminal key. */
function matchCommand(
  event: KeyEvent,
  userBindings?: Readonly<Record<string, string | readonly string[] | false>>,
  value = snapshot(),
) {
  const { keys } = resolveCommandKeys({
    defaults: historyCommandKeyDefaults(),
    userBindings,
  });
  return buildHistoryCommands({
    getSnapshot: () => value,
    handlers: noopHandlers,
    resolvedKeys: keys,
  }).find((command) => command.match(event))?.id;
}

describe("history command authority", () => {
  test("history distinguishes Ctrl+J from both spellings of Enter", () => {
    const bindings = { "hunk.history.undo": "ctrl+j", "hunk.history.openSelection": "return" };
    expect(matchCommand(key("return", "\r"), bindings)).toBe("hunk.history.openSelection");
    expect(matchCommand(key("enter", "\r"), bindings)).toBe("hunk.history.openSelection");
    expect(matchCommand(key("linefeed", "\n"), bindings)).toBe("hunk.history.undo");
  });

  test("drives keyboard dispatch, canonical menu identity, and help from resolved bindings", () => {
    expect(matchCommand(key("down", ""))).toBe("hunk.history.nextCommit");
    expect(matchCommand(key("down", "", false, true))).toBe("hunk.history.extendNext");
    expect(matchCommand(key("letter", "J"))).toBe("hunk.history.extendNext");
    expect(matchCommand(key("up", "", false, true))).toBe("hunk.history.extendPrevious");
    expect(matchCommand(key("letter", "K"))).toBe("hunk.history.extendPrevious");
    expect(matchCommand(key("letter", "j"))).toBe("hunk.history.nextCommit");
    expect(matchCommand(key("letter", "v"))).toBe("hunk.history.startVisualSelection");
    expect(
      matchCommand(key("escape", ""), undefined, {
        ...snapshot(),
        visualSelectionActive: true,
      }),
    ).toBe("hunk.history.clearSelection");
    expect(matchCommand(key("space", " "))).toBe("hunk.history.pageDown");
    expect(matchCommand(key("letter", "f"))).toBe("hunk.history.pageDown");
    expect(matchCommand(key("letter", "b"))).toBe("hunk.history.pageUp");
    expect(matchCommand(key("space", " ", false, true))).toBe("hunk.history.pageUp");
    expect(matchCommand(key("letter", "d"))).toBe("hunk.history.halfPageDown");
    expect(matchCommand(key("d", "", true))).toBe("hunk.history.halfPageDown");
    expect(matchCommand(key("letter", "u"))).toBe("hunk.history.undo");
    expect(matchCommand(key("u", "", true))).toBe("hunk.history.halfPageUp");
    expect(matchCommand(key("c", "\x03", true))).toBe("hunk.app.quit");
    expect(matchCommand(key("t"))).toBe("hunk.view.openThemeSelector");
    expect(historyCommand("hunk.history.openFirstParent").title).toBe("Compare with first parent");

    const { keys } = resolveCommandKeys({
      defaults: historyCommandKeyDefaults(),
      userBindings: { "hunk.history.nextCommit": "ctrl+n" },
    });
    const commands = buildHistoryCommands({
      getSnapshot: snapshot,
      handlers: noopHandlers,
      resolvedKeys: keys,
    });
    const helpRows = buildHistoryHelpSections(commands).flatMap((section) => section.rows);
    expect(helpRows).toContainEqual({ keys: "Ctrl+N", description: "next commit" });
    expect(helpRows).toContainEqual({ keys: "v", description: "start review range" });
    expect(helpRows).toContainEqual({ keys: "Esc", description: "clear review range" });
    expect(helpRows).toContainEqual({
      keys: "PageUp / b / Shift+Space",
      description: "page up",
    });
    expect(helpRows).toContainEqual({
      keys: "Shift+Up / K",
      description: "extend review range up",
    });
    expect(helpRows).toContainEqual({ keys: "t", description: "choose theme" });
  });

  test("remaps and unbinds history independently through the shared keymap", () => {
    expect(
      matchCommand(key("n", "", true), {
        "hunk.history.nextCommit": "ctrl+n",
        "hunk.history.previousCommit": false,
      }),
    ).toBe("hunk.history.nextCommit");
    expect(
      matchCommand(key("down", ""), {
        "hunk.history.nextCommit": "ctrl+n",
      }),
    ).toBeUndefined();
    expect(
      matchCommand(key("up", ""), {
        "hunk.history.previousCommit": false,
      }),
    ).toBeUndefined();
    expect(
      matchCommand(key("c", "\x03", true), {
        "hunk.history.nextCommit": "ctrl+c",
      }),
    ).toBe("hunk.history.nextCommit");
    expect(
      matchCommand(key("c", "\x03", true), {
        "hunk.app.quit": false,
      }),
    ).toBeUndefined();
    expect(
      matchCommand(key("x"), {
        "hunk.history.startVisualSelection": "x",
      }),
    ).toBe("hunk.history.startVisualSelection");
    expect(
      matchCommand(key("letter", "v"), {
        "hunk.history.startVisualSelection": false,
      }),
    ).toBeUndefined();
  });

  test("derives parent and search enabled state from current snapshot", () => {
    const enabled = (id: HistoryCommandId, value = snapshot()) =>
      isHistoryCommandEnabled(id, value);
    expect(enabled("hunk.history.openFirstParent")).toBe(false);
    expect(enabled("hunk.history.openFirstParent", snapshot(["p1", "p2"]))).toBe(true);
    expect(enabled("hunk.history.openParent", snapshot(["p1", "p2"]))).toBe(true);
    const range = { ...snapshot(["p1", "p2"]), selectionAnchor: 1 };
    expect(enabled("hunk.history.openFirstParent", range)).toBe(false);
    expect(enabled("hunk.history.openParent", range)).toBe(false);
    expect(enabled("hunk.history.nextMatch")).toBe(false);
    expect(enabled("hunk.history.clearSelection")).toBe(false);
    expect(
      enabled("hunk.history.clearSelection", { ...snapshot(), visualSelectionActive: true }),
    ).toBe(true);
  });

  test("holds Undo and Redo during a graph switch or query replacement but not a refresh", () => {
    for (const id of ["hunk.history.undo", "hunk.history.redo"] as const) {
      expect(isHistoryCommandEnabled(id, snapshot())).toBe(true);
      expect(isHistoryCommandEnabled(id, { ...snapshot(), stagingGraph: true })).toBe(false);
      expect(isHistoryCommandEnabled(id, { ...snapshot(), queryTransitionPending: true })).toBe(
        false,
      );
      expect(isHistoryCommandEnabled(id, { ...snapshot(), sourceTransitionPending: true })).toBe(
        true,
      );
    }
  });

  test("holds operations during a graph switch or query replacement but not a refresh", () => {
    for (const id of [
      "hunk.history.abandon",
      "hunk.history.squash",
      "hunk.history.rebase",
      "hunk.history.create",
      "hunk.history.createBetween",
      "hunk.history.changeWorkingCopy",
    ] as const) {
      expect(isHistoryCommandEnabled(id, snapshot())).toBe(true);
      expect(isHistoryCommandEnabled(id, { ...snapshot(), stagingGraph: true })).toBe(false);
      const refreshing = { ...snapshot(), sourceTransitionPending: true };
      expect(isHistoryCommandEnabled(id, refreshing)).toBe(true);
      expect(isHistoryCommandEnabled(id, { ...refreshing, queryTransitionPending: true })).toBe(
        false,
      );
    }
  });

  test("enables in-entry paging and jump-to-first on boundary oversized rows", () => {
    const base = snapshot();
    expect(isHistoryCommandEnabled("hunk.history.previousCommit", base)).toBe(false);
    expect(isHistoryCommandEnabled("hunk.history.extendPrevious", base)).toBe(false);
    expect(isHistoryCommandEnabled("hunk.history.pageUp", base)).toBe(false);
    expect(isHistoryCommandEnabled("hunk.history.halfPageUp", base)).toBe(false);
    expect(isHistoryCommandEnabled("hunk.history.jumpToFirst", base)).toBe(false);
    expect(isHistoryCommandEnabled("hunk.history.nextCommit", base)).toBe(false);
    expect(isHistoryCommandEnabled("hunk.history.extendNext", base)).toBe(false);
    expect(isHistoryCommandEnabled("hunk.history.jumpToLast", base)).toBe(false);
    expect(isHistoryCommandEnabled("hunk.history.pageDown", base)).toBe(true);
    expect(isHistoryCommandEnabled("hunk.history.halfPageDown", base)).toBe(true);

    // Any last entry can be taller than a short window, so only an empty history turns paging off.
    const empty: LogSnapshot = { ...base, rows: [] };
    expect(isHistoryCommandEnabled("hunk.history.pageDown", empty)).toBe(false);
    expect(isHistoryCommandEnabled("hunk.history.halfPageDown", empty)).toBe(false);

    const scrolledFirst: LogSnapshot = { ...base, selected: 0, entryScroll: 4 };
    expect(isHistoryCommandEnabled("hunk.history.pageUp", scrolledFirst)).toBe(true);
    expect(isHistoryCommandEnabled("hunk.history.halfPageUp", scrolledFirst)).toBe(true);
    expect(isHistoryCommandEnabled("hunk.history.jumpToFirst", scrolledFirst)).toBe(true);
    expect(isHistoryCommandEnabled("hunk.history.previousCommit", scrolledFirst)).toBe(false);
    expect(isHistoryCommandEnabled("hunk.history.extendPrevious", scrolledFirst)).toBe(false);

    const cutoffLast: LogSnapshot = {
      ...base,
      rows: [{ ...base.rows[0]!, cutoffLanes: [0] }],
    };
    expect(isHistoryCommandEnabled("hunk.history.pageDown", cutoffLast)).toBe(true);
    expect(isHistoryCommandEnabled("hunk.history.halfPageDown", cutoffLast)).toBe(true);
    expect(isHistoryCommandEnabled("hunk.history.nextCommit", cutoffLast)).toBe(false);
    expect(isHistoryCommandEnabled("hunk.history.extendNext", cutoffLast)).toBe(false);
    expect(isHistoryCommandEnabled("hunk.history.jumpToLast", cutoffLast)).toBe(false);

    const nativeAfterLast: LogSnapshot = {
      ...base,
      rows: [
        {
          ...base.rows[0]!,
          commit: {
            ...base.rows[0]!.commit,
            nativeGraph: { body: ["@  ", "│  ", "│  "], after: ["~"] },
          },
        },
      ],
    };
    expect(isHistoryCommandEnabled("hunk.history.pageDown", nativeAfterLast)).toBe(true);
    expect(isHistoryCommandEnabled("hunk.history.halfPageDown", nativeAfterLast)).toBe(true);
    expect(isHistoryCommandEnabled("hunk.history.nextCommit", nativeAfterLast)).toBe(false);
    expect(isHistoryCommandEnabled("hunk.history.extendNext", nativeAfterLast)).toBe(false);
    expect(isHistoryCommandEnabled("hunk.history.jumpToLast", nativeAfterLast)).toBe(false);

    const nativeBodyOnlyLast: LogSnapshot = {
      ...base,
      rows: [
        {
          ...base.rows[0]!,
          commit: {
            ...base.rows[0]!.commit,
            nativeGraph: { body: ["@  ", "│  ", "│  "], after: [] },
          },
        },
      ],
    };
    expect(isHistoryCommandEnabled("hunk.history.pageDown", nativeBodyOnlyLast)).toBe(true);
    expect(isHistoryCommandEnabled("hunk.history.halfPageDown", nativeBodyOnlyLast)).toBe(true);
  });
});

test("marks preserve paging bindings, remaps, context labels, and clear availability", () => {
  expect(matchCommand(key("x"))).toBeUndefined();
  expect(matchCommand(key("space", " "))).toBe("hunk.history.pageDown");
  expect(matchCommand(key("space", " ", false, true))).toBe("hunk.history.pageUp");
  expect(matchCommand(key("x"))).toBeUndefined();
  expect(matchCommand(key("s", "S", false, true))).toBe("hunk.history.squash");
  expect(matchCommand(key("r", "R", false, true))).toBe("hunk.history.rebase");
  const marked: LogSnapshot = {
    ...snapshot(),
    marks: [
      {
        kind: "resolved",
        revisionId: "commit",
        mark: { revisionId: "commit", subject: "subject", seenUnder: "test" },
      },
    ],
  };
  const build = (value: LogSnapshot) =>
    buildHistoryCommands({ getSnapshot: () => value, handlers: noopHandlers });
  expect(build(marked).find((c) => c.id === "hunk.history.openSelection")?.title).toBe(
    "Open highlighted revision",
  );
  expect(
    build({ ...marked, selectionAnchor: 0 }).find((c) => c.id === "hunk.history.openSelection")
      ?.title,
  ).toBe("Open review range");
  expect(isHistoryCommandEnabled("hunk.history.clearSelection", marked)).toBe(false);
  expect(isHistoryCommandEnabled("hunk.history.clearSelection", snapshot())).toBe(false);
  expect(
    buildHistoryHelpSections(build(marked))
      .flatMap((section) => section.rows)
      .some((row) => row.description === "mark/unmark revision"),
  ).toBe(false);
});

test("operation locks follow command identity through remapped keyboard bindings", () => {
  let phase: HistoryOperationSnapshot["phase"] = "destination";
  let visit: symbol | null = Symbol("visit");
  const invoked: string[] = [];
  const handlers = Object.fromEntries(
    historyCommandKeyDefaults().map(({ id }) => [id, () => invoked.push(id)]),
  ) as unknown as HistoryCommandHandlers;
  const { keys } = resolveCommandKeys({
    defaults: historyCommandKeyDefaults(),
    userBindings: {
      "hunk.history.editRevset": "ctrl+e",
      "hunk.history.refresh": "ctrl+r",
      "hunk.history.extendNext": "ctrl+n",
      "hunk.history.nextCommit": "x",
    },
  });
  const value = {
    ...snapshot(["parent"]),
    query: { editable: true },
    historyDone: false,
  } as LogSnapshot;
  const commands = buildHistoryCommands({
    getSnapshot: () => value,
    getOperation: () => ({ visit, phase }),
    handlers,
    resolvedKeys: keys,
  });
  expect(dispatchAppCommand(commands, key("e", "", true))).toBeUndefined();
  expect(dispatchAppCommand(commands, key("r", "", true))).toBeUndefined();
  expect(dispatchAppCommand(commands, key("n", "", true))).toBeUndefined();
  expect(dispatchAppCommand(commands, key("x"))?.id).toBe("hunk.history.nextCommit");
  visit = null;
  expect(dispatchAppCommand(commands, key("e", "", true))?.id).toBe("hunk.history.editRevset");
  expect(dispatchAppCommand(commands, key("r", "", true))?.id).toBe("hunk.history.refresh");
  expect(invoked).toEqual([
    "hunk.history.nextCommit",
    "hunk.history.editRevset",
    "hunk.history.refresh",
  ]);
});

test("help describes operation keys and excludes commands locked in that phase", () => {
  const commands = buildHistoryCommands({
    getSnapshot: () => ({ ...snapshot(), query: { editable: true } }) as LogSnapshot,
    handlers: noopHandlers,
  });
  const dest = buildHistoryHelpSections(commands, { phase: "destination", operation: "rebase" });
  expect(dest[0]?.title).toBe("Destination");
  expect(dest[0]?.rows).toContainEqual({
    keys: "o / A / B",
    description: "choose onto, after or before",
  });
  expect(dest[0]?.rows.some((row) => row.keys === "s")).toBe(false);
  expect(
    buildHistoryHelpSections(commands, {
      phase: "destination",
      operation: "rebase",
      canMoveDescendants: true,
    })[0]?.rows,
  ).toContainEqual({ keys: "s", description: "move with or without descendants" });
  // Rebase follows JJ's default for an emptied source, so help names no `e` key.
  expect(dest[0]?.rows.some((row) => row.keys === "e")).toBe(false);
  expect(
    dest
      .flatMap((section) => section.rows)
      .some((row) => row.description === "extend selection down"),
  ).toBe(false);
  const squash = buildHistoryHelpSections(commands, { phase: "destination", operation: "squash" });
  const squashRows = squash.flatMap((section) => section.rows);
  expect(squashRows.some((row) => row.keys === "d" || row.description.includes("details"))).toBe(
    false,
  );
  expect(squashRows).toContainEqual({
    keys: "PgUp / PgDn",
    description: "scroll messages when they overflow",
  });
  expect(buildHistoryHelpSections(commands)[0]?.title).toBe("Navigation");
});

test("ordinary revision selection commands have distinct remappable keys and lifecycle guards", () => {
  expect(matchCommand(key("m"))).toBe("hunk.history.toggleRevisionSelection");
  expect(matchCommand(key("letter", "M"))).toBe("hunk.history.clearRevisionSelection");
  expect(matchCommand(key("z"), { "hunk.history.toggleRevisionSelection": "z" })).toBe(
    "hunk.history.toggleRevisionSelection",
  );
  expect(isHistoryCommandEnabled("hunk.history.clearRevisionSelection", snapshot())).toBe(false);
  expect(
    isHistoryCommandEnabled("hunk.history.toggleRevisionSelection", {
      ...snapshot(),
      markStatus: "refresh-failed",
    }),
  ).toBe(false);
  for (const phase of ["destination", "preparing", "applying"] as const) {
    const commands = buildHistoryCommands({
      getSnapshot: snapshot,
      handlers: noopHandlers,
      getOperation: () => ({ visit: Symbol("test"), phase }),
    });
    expect(
      commands.find((c) => c.id === "hunk.history.toggleRevisionSelection")!.isEnabled!(),
    ).toBe(false);
    expect(commands.find((c) => c.id === "hunk.history.clearRevisionSelection")!.isEnabled!()).toBe(
      false,
    );
  }
});

test("recovery defaults distinguish case/modifiers and follow effective remaps and help", () => {
  expect(matchCommand(key("u"))).toBe("hunk.history.undo");
  expect(matchCommand(key("r"))).toBe("hunk.history.redo");
  expect(matchCommand(key("r", "\x12", true))).toBe("hunk.history.refresh");
  expect(matchCommand(key("u", "\x15", true))).toBe("hunk.history.halfPageUp");
  expect(matchCommand(key("u", "U", false, true))).not.toBe("hunk.history.undo");
  expect(matchCommand(key("r", "R", false, true))).toBe("hunk.history.rebase");
  const userBindings = {
    "hunk.history.undo": "alt+z",
    "hunk.history.redo": false,
    "hunk.history.refresh": "ctrl+l",
  } as const;
  expect(matchCommand(key("u"), userBindings)).toBeUndefined();
  expect(matchCommand(key("r"), userBindings)).toBeUndefined();
  expect(matchCommand(key("r", "\x12", true), userBindings)).toBeUndefined();
  expect(matchCommand(key("l", "\x0c", true), userBindings)).toBe("hunk.history.refresh");
  expect(matchCommand({ ...key("z"), option: true } as KeyEvent, userBindings)).toBe(
    "hunk.history.undo",
  );
  const { keys } = resolveCommandKeys({ defaults: historyCommandKeyDefaults(), userBindings });
  const commands = buildHistoryCommands({
    getSnapshot: snapshot,
    handlers: noopHandlers,
    resolvedKeys: keys,
  });
  const help = buildHistoryHelpSections(commands).flatMap((section) => section.rows);
  expect(help).toContainEqual({ keys: "Alt+Z", description: "undo" });
  expect(help).toContainEqual({ keys: "Ctrl+L", description: "refresh history" });
  expect(help.some((row) => row.description === "redo")).toBe(false);
});

test("n and Ctrl+N create directly while Next match remains remappable", () => {
  expect(matchCommand(key("n"))).toBe("hunk.history.create");
  expect(matchCommand(key("n", "", true))).toBe("hunk.history.create");
  expect(historyCommand("hunk.history.create").title).toBe("New revision");
  expect(historyCommand("hunk.history.nextMatch").defaultKeys).toEqual([]);
  expect(matchCommand(key("n"), { "hunk.history.nextMatch": "n" })).toBe("hunk.history.nextMatch");
});

test("Edit and both creation commands share transition and active-visit guards", () => {
  const visit = Symbol("insert");
  const commands = buildHistoryCommands({
    getSnapshot: () => snapshot(),
    handlers: noopHandlers,
    getOperation: () => ({ visit, phase: "preparing" }),
  });
  for (const id of [
    "hunk.history.changeWorkingCopy",
    "hunk.history.create",
    "hunk.history.createBetween",
  ] as const) {
    expect(historyCommand(id).publicToExtensions).toBe(false);
    expect(isHistoryCommandEnabled(id, { ...snapshot(), queryTransitionPending: true })).toBe(
      false,
    );
    expect(commands.find((c) => c.id === id)!.isEnabled!()).toBe(false);
  }
  expect(historyCommand("hunk.history.createBetween").defaultKeys).toEqual(["alt+n"]);
  // `e` moves the working copy, as in jjui. `i` and `D` edit the description.
  expect(matchCommand(key("e"))).toBe("hunk.history.changeWorkingCopy");
  expect(matchCommand(key("i"))).toBe("hunk.history.editSummary");
  expect(matchCommand(key("D"))).toBe("hunk.history.editDescription");
  expect(matchCommand(key("E"))).toBeUndefined();
});

test("graph view key: Alt+G is the default for Graph view and help lists it before Ctrl+G", () => {
  expect(historyCommand("hunk.history.toggleGraph").defaultKeys).toEqual(["alt+g"]);
  expect(matchCommand(Object.assign(key("g"), { meta: true }))).toBe("hunk.history.toggleGraph");
  expect(matchCommand(key("g", "\x07", true))).toBe("hunk.history.toggleNativeGraph");
  expect(matchCommand(Object.assign(key("m"), { meta: true }))).toBe("hunk.history.toggleMinimal");
  expect(
    matchCommand(Object.assign(key("g"), { meta: true }), { "hunk.history.toggleGraph": false }),
  ).toBeUndefined();
  expect(
    matchCommand(Object.assign(key("g"), { meta: true }), { "hunk.history.refresh": "alt+g" }),
  ).toBe("hunk.history.refresh");

  const { keys } = resolveCommandKeys({
    defaults: historyCommandKeyDefaults(),
    userBindings: undefined,
  });
  const commands = buildHistoryCommands({
    getSnapshot: snapshot,
    handlers: noopHandlers,
    resolvedKeys: keys,
  });
  const application = buildHistoryHelpSections(commands).find(
    (section) => section.title === "Application",
  )!;
  const graph = application.rows.findIndex((row) => row.description === "graph view");
  expect(application.rows[graph]).toEqual({ keys: "Alt+G", description: "graph view" });
  expect(application.rows[graph + 1]).toEqual({
    keys: "Ctrl+G",
    description: "graph view (jj style)",
  });
});

test("Alt+N opens New between through the shared remappable command", () => {
  expect(matchCommand(Object.assign(key("n"), { meta: true }))).toBe("hunk.history.createBetween");
  expect(historyCommand("hunk.history.createBetween").title).toBe("New between…");
  expect(
    matchCommand(Object.assign(key("n"), { meta: true }), { "hunk.history.createBetween": false }),
  ).toBeUndefined();
});

for (const phase of ["creation", "preparing", "confirmation"] as const)
  test(`New between ${phase} help reserves Space and retains effective paging alternatives`, () => {
    const { keys } = resolveCommandKeys({
      defaults: historyCommandKeyDefaults(),
      userBindings: { "hunk.history.pageDown": ["space", "ctrl+f"] },
    });
    const commands = buildHistoryCommands({
      getSnapshot: snapshot,
      handlers: noopHandlers,
      resolvedKeys: keys,
    });
    const sections = buildHistoryHelpSections(commands, {
      phase,
      operation: "create",
      creationEntry: "insert",
    });
    const rows = sections.flatMap((section) => section.rows);
    expect(sections[0]?.title).toBe("New between");
    expect(rows).toContainEqual({ keys: "Space", description: "select/unselect Before" });
    expect(rows).toContainEqual({ keys: "Enter", description: "create when ready" });
    expect(rows.find((row) => row.description === "page down")?.keys).toBe("Ctrl+F");
    expect(rows.find((row) => row.description === "page up")?.keys).toContain("Shift+Space");
    expect(rows.some((row) => row.description === "edit summary…")).toBe(false);
    expect(
      buildHistoryHelpSections(commands)
        .flatMap((section) => section.rows)
        .find((row) => row.description === "page down")?.keys,
    ).toContain("Space");
  });

test("toggleRevisionSelection stays enabled while pendingMarkEdits drain, and extendPrevious while navigating", () => {
  expect(
    isHistoryCommandEnabled("hunk.history.toggleRevisionSelection", {
      ...snapshot(),
      pendingMarkEdits: 2,
    }),
  ).toBe(true);
  expect(
    isHistoryCommandEnabled("hunk.history.toggleRevisionSelection", {
      ...snapshot(),
      markStatus: "refresh-failed",
      pendingMarkEdits: 1,
    }),
  ).toBe(false);
  expect(
    isHistoryCommandEnabled("hunk.history.toggleRevisionSelection", {
      ...snapshot(),
      marks: [
        {
          kind: "unresolved",
          mark: { revisionId: "gone", subject: "gone", seenUnder: "default" },
          reason: "missing",
        },
      ],
    }),
  ).toBe(false);
  expect(
    isHistoryCommandEnabled("hunk.history.extendPrevious", {
      ...snapshot(),
      selected: 0,
      navigating: true,
    }),
  ).toBe(true);
  // Plain previousCommit stays disabled at row 0 (#hk-175).
  expect(
    isHistoryCommandEnabled("hunk.history.previousCommit", {
      ...snapshot(),
      selected: 0,
      navigating: true,
    }),
  ).toBe(false);
});

test("editSummary, editDescription, and toggleRevisionSelection stay enabled during a refresh", () => {
  for (const id of ["hunk.history.editSummary", "hunk.history.editDescription"] as const) {
    expect(isHistoryCommandEnabled(id, { ...snapshot(), sourceTransitionPending: true })).toBe(
      true,
    );
    expect(isHistoryCommandEnabled(id, { ...snapshot(), stagingGraph: true })).toBe(false);
    expect(
      isHistoryCommandEnabled(id, {
        ...snapshot(),
        sourceTransitionPending: true,
        queryTransitionPending: true,
      }),
    ).toBe(false);
  }
  expect(
    isHistoryCommandEnabled("hunk.history.toggleRevisionSelection", {
      ...snapshot(),
      markStatus: "checking",
      sourceTransitionPending: true,
    }),
  ).toBe(true);
  expect(
    isHistoryCommandEnabled("hunk.history.toggleRevisionSelection", {
      ...snapshot(),
      markStatus: "refresh-failed",
    }),
  ).toBe(false);
  expect(
    isHistoryCommandEnabled("hunk.history.toggleRevisionSelection", {
      ...snapshot(),
      queryTransitionPending: true,
    }),
  ).toBe(false);
});

test("history resolves Undo, Redo and New with the stricter chord parser", () => {
  expect(matchCommand(key("u"))).toBe("hunk.history.undo");
  expect(matchCommand(key("r"))).toBe("hunk.history.redo");
  expect(matchCommand(key("n"))).toBe("hunk.history.create");
  expect(matchCommand(key("n", "\x0e", true))).toBe("hunk.history.create");
});
