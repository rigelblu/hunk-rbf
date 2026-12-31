import { expect, test } from "bun:test";
import type { LogSnapshot } from "./controller";
import { planHistorySelectionFooter, type HistoryFooterFacts } from "./historySelectionFooter";
import { HISTORY_COMMAND_CATALOG } from "../../core/run/historyCommandCatalog";

interface TestFooterState {
  selected?: number;
  /** The highlight is on a selected revision; true unless a state says otherwise. */
  on?: boolean;
  unresolved?: boolean;
  immutable?: boolean;
  range?: boolean;
  empty?: boolean;
  files?: boolean;
  snapshot?: Partial<LogSnapshot>;
  facts?: Partial<HistoryFooterFacts>;
}

const DEFAULT_KEYS = new Map(
  HISTORY_COMMAND_CATALOG.map((command) => [command.id as string, command.defaultKeys]),
);

/** Plan the footer over four revisions, with the first ones selected. */
function planTestFooter(state: TestFooterState, width: number, keys = DEFAULT_KEYS) {
  const selected = state.selected ?? 0;
  const rows = state.empty
    ? []
    : [0, 1, 2, 3].map((index) => ({
        commit: { revisionId: `r${index}`, isImmutable: Boolean(state.immutable) && index === 0 },
      }));
  const marks = Array.from({ length: selected }, (_, index) =>
    state.unresolved && index === 0
      ? { kind: "unresolved", mark: { revisionId: "gone" } }
      : { kind: "resolved", revisionId: `r${index}`, mark: { revisionId: `r${index}` } },
  );
  const snapshot = {
    rows,
    marks,
    markStatus: "ready",
    selected: selected > 0 && state.on !== false ? selected - 1 : 3,
    historyDone: true,
    insideFiles: Boolean(state.files),
    fileSelection: state.files ? { focusPath: "a.txt", selected: new Set() } : null,
    ...state.snapshot,
  } as unknown as LogSnapshot;
  return planHistorySelectionFooter(
    snapshot,
    width,
    keys,
    () => {},
    () => {},
    () => {},
    state.range ? 2 : null,
    {
      provider: "Jujutsu history",
      editableQuery: true,
      canReviewRange: true,
      hasOperations: true,
      canSwitchRepository: true,
      isOutOfDate: false,
      canEditSummary: true,
      ...state.facts,
    },
  );
}

/** Read the row of keys as it's drawn. */
function readTestRow(state: TestFooterState, width: number, keys = DEFAULT_KEYS) {
  return planTestFooter(state, width, keys)
    .actions.map((action) => `${action.keyLabel} ${action.label}`)
    .join(" · ");
}

/** The exact rows of the design brief, `#hk-210`. */
const DRAWN: [string, TestFooterState, Record<number, string>][] = [
  [
    "nothing selected",
    {},
    {
      60: "m Select · i Edit summary · n New · S Squash · F10 Menu",
      80: "m Select · i Edit summary · n New · S Squash · R Rebase · a Abandon · F10 Menu",
      100: "m Select · i Edit summary · n New · S Squash · R Rebase · a Abandon · u Undo · F10 Menu",
      140: "m Select · i Edit summary · n New · S Squash · R Rebase · a Abandon · u Undo · Enter Open · Ctrl+O Switch repository · F10 Menu",
    },
  ],
  [
    "one selected",
    { selected: 1 },
    {
      60: "m Unselect · M Clear · n New · S Squash · F10 Menu",
      80: "m Unselect · M Clear · n New · S Squash · R Rebase · a Abandon · F10 Menu",
      100: "m Unselect · M Clear · n New · S Squash · R Rebase · a Abandon · u Undo · Enter Open · F10 Menu",
      140: "m Unselect · M Clear · n New · S Squash · R Rebase · a Abandon · u Undo · Enter Open · Ctrl+O Switch repository · F10 Menu",
    },
  ],
  [
    "two or more selected",
    { selected: 2 },
    {
      60: "m Unselect · M Clear · n New · S Squash · F10 Menu",
      80: "m Unselect · M Clear · n New · S Squash · R Rebase · u Undo · F10 Menu",
      100: "m Unselect · M Clear · n New · S Squash · R Rebase · u Undo · Enter Open · F10 Menu",
      140: "m Unselect · M Clear · n New · S Squash · R Rebase · u Undo · Enter Open · Ctrl+O Switch repository · F10 Menu",
    },
  ],
  [
    "an immutable revision selected",
    { selected: 1, immutable: true },
    {
      60: "m Unselect · M Clear · n New · u Undo · F10 Menu",
      80: "m Unselect · M Clear · n New · u Undo · Enter Open · F10 Menu",
      100: "m Unselect · M Clear · n New · u Undo · Enter Open · Ctrl+O Switch repository · F10 Menu",
      140: "m Unselect · M Clear · n New · u Undo · Enter Open · Ctrl+O Switch repository · F10 Menu",
    },
  ],
  [
    "a review range",
    { range: true },
    {
      60: "m Select · R Rebase · u Undo · Enter Open · F10 Menu",
      80: "m Select · R Rebase · u Undo · Enter Open · F10 Menu",
      100: "m Select · R Rebase · u Undo · Enter Open · Ctrl+O Switch repository · F10 Menu",
      140: "m Select · R Rebase · u Undo · Enter Open · Ctrl+O Switch repository · F10 Menu",
    },
  ],
  [
    "a review range and one selected",
    { range: true, selected: 1 },
    {
      60: "m Unselect · M Clear · n New · S Squash · F10 Menu",
      80: "m Unselect · M Clear · n New · S Squash · a Abandon · u Undo · F10 Menu",
      100: "m Unselect · M Clear · n New · S Squash · a Abandon · u Undo · Enter Open · F10 Menu",
      140: "m Unselect · M Clear · n New · S Squash · a Abandon · u Undo · Enter Open · Ctrl+O Switch repository · F10 Menu",
    },
  ],
  [
    "a selected revision not found",
    { selected: 1, unresolved: true, on: false },
    {
      60: "M Clear · r Review unresolved · u Undo · F10 Menu",
      80: "M Clear · r Review unresolved · u Undo · Enter Open · F10 Menu",
      100: "M Clear · r Review unresolved · u Undo · Enter Open · Ctrl+O Switch repository · F10 Menu",
      140: "M Clear · r Review unresolved · u Undo · Enter Open · Ctrl+O Switch repository · F10 Menu",
    },
  ],
  [
    "history out of date after an action",
    { facts: { isOutOfDate: true } },
    {
      60: "m Select · Enter Open · F10 Menu",
      80: "m Select · Enter Open · F10 Menu",
      100: "m Select · Enter Open · F10 Menu",
      140: "m Select · Enter Open · F10 Menu",
    },
  ],
  [
    "no revisions in the view",
    { empty: true },
    {
      60: "u Undo · Ctrl+O Switch repository · F10 Menu",
      80: "u Undo · Ctrl+O Switch repository · F10 Menu",
      100: "u Undo · Ctrl+O Switch repository · F10 Menu",
      140: "u Undo · Ctrl+O Switch repository · F10 Menu",
    },
  ],
  [
    "a revision's files",
    { files: true },
    {
      60: "m Select file · s Split · h Back · F10 Menu",
      80: "m Select file · s Split · h Back · F10 Menu",
      100: "m Select file · s Split · h Back · F10 Menu",
      140: "m Select file · s Split · h Back · F10 Menu",
    },
  ],
  [
    "Git history",
    { facts: { hasOperations: false } },
    {
      60: "m Select · Enter Open · F10 Menu",
      80: "m Select · Enter Open · Ctrl+O Switch repository · F10 Menu",
      100: "m Select · Enter Open · Ctrl+O Switch repository · F10 Menu",
      140: "m Select · Enter Open · Ctrl+O Switch repository · F10 Menu",
    },
  ],
  [
    "Git history, one selected",
    { selected: 1, facts: { hasOperations: false } },
    {
      60: "m Unselect · M Clear · Enter Open · F10 Menu",
      80: "m Unselect · M Clear · Enter Open · Ctrl+O Switch repository · F10 Menu",
      100: "m Unselect · M Clear · Enter Open · Ctrl+O Switch repository · F10 Menu",
      140: "m Unselect · M Clear · Enter Open · Ctrl+O Switch repository · F10 Menu",
    },
  ],
  [
    "nothing selected, 15 rows high",
    { facts: { canEditSummary: false } },
    {
      60: "m Select · n New · S Squash · R Rebase · F10 Menu",
      80: "m Select · n New · S Squash · R Rebase · a Abandon · u Undo · F10 Menu",
      100: "m Select · n New · S Squash · R Rebase · a Abandon · u Undo · Enter Open · F10 Menu",
      140: "m Select · n New · S Squash · R Rebase · a Abandon · u Undo · Enter Open · Ctrl+O Switch repository · F10 Menu",
    },
  ],
];

for (const [name, state, rows] of DRAWN)
  test(`the footer shows the keys that work with ${name}`, () => {
    for (const [width, row] of Object.entries(rows))
      expect(readTestRow(state, Number(width))).toBe(row);
  });

test("the keys take one row at every width, the last ones first to go and Menu always there", () => {
  const longClear = new Map(DEFAULT_KEYS).set("hunk.history.clearRevisionSelection", [
    "ctrl+meta+alt+shift+backspace",
  ]);
  for (const keys of [DEFAULT_KEYS, longClear])
    for (const [, state] of DRAWN) {
      const all = readTestRow(state, 400, keys).split(" · ");
      for (let width = 28; width <= 200; width++) {
        const row = readTestRow(state, width, keys);
        const shown = row.split(" · ");
        const reserved =
          row.startsWith("m Select") && (state.files || Boolean(state.selected)) ? 2 : 0;
        expect(row.length + reserved).toBeLessThanOrEqual(width - 2);
        expect(shown.at(-1)).toBe("F10 Menu");
        expect(shown.slice(0, -1)).toEqual(all.slice(0, shown.length - 1));
        if (shown.length === all.length) continue;
        const widest = [...all.slice(0, shown.length), "F10 Menu"].join(" · ");
        const toggles =
          widest.startsWith("m Select") && (state.files || Boolean(state.selected)) ? 2 : 0;
        expect(widest.length + toggles).toBeGreaterThan(width - 2);
      }
    }
});

test("moving the highlight on or off a selected revision never adds or removes a key", () => {
  for (const selected of [1, 2])
    for (let width = 28; width <= 200; width++) {
      const on = readTestRow({ selected }, width);
      const off = readTestRow({ selected, on: false }, width);
      expect(off).toBe(on.replace("m Unselect", "m Select"));
      expect(on).toContain("m Unselect");
    }
});

test("inside files, moving onto a selected file never adds or removes a key", () => {
  const fileSelection = { focusPath: "a.txt", selected: new Set(["a.txt"]) };
  const on = {
    files: true,
    snapshot: { fileSelection } as unknown as Partial<LogSnapshot>,
  };
  for (let width = 28; width <= 80; width++)
    expect(readTestRow({ files: true }, width)).toBe(
      readTestRow(on, width).replace("m Unselect file", "m Select file"),
    );
});

test("each key is there unless one of its own reasons applies, in every combination", () => {
  const both = [false, true];
  for (const selected of [0, 1, 2, 3])
    for (const range of both)
      for (const immutable of both)
        for (const unresolved of both)
          for (const failed of both)
            for (const empty of both)
              for (const git of both)
                for (const stale of both)
                  for (const small of both)
                    for (const fixed of both) {
                      if (!selected && (immutable || unresolved || failed)) continue;
                      if (empty && selected > 0 && !unresolved) continue;
                      const row = readTestRow(
                        {
                          selected,
                          range,
                          immutable: immutable && !unresolved,
                          unresolved,
                          empty,
                          snapshot: { markRefreshFailed: failed },
                          facts: {
                            hasOperations: !git,
                            isOutOfDate: stale,
                            canEditSummary: !small,
                            canSwitchRepository: !fixed,
                          },
                        },
                        400,
                      );
                      const has = (key: string) => row.split(" · ").some((x) => x.startsWith(key));
                      const broken = unresolved || failed;
                      const immutableSelected = immutable && !unresolved;
                      const noOperations = git || stale || broken || empty;
                      const rangeOnly = range && !selected;
                      expect({
                        toggle: has("m "),
                        clear: has("M "),
                        review: has("r "),
                        summary: has("i "),
                        create: has("n "),
                        squash: has("S "),
                        rebase: has("R "),
                        abandon: has("a "),
                        undo: has("u "),
                        open: has("Enter "),
                        switch: has("Ctrl+O "),
                        menu: has("F10 "),
                      }).toEqual({
                        toggle: !broken && !empty,
                        clear: selected > 0,
                        review: unresolved,
                        summary: !noOperations && !selected && !range && !small,
                        create: !noOperations && !rangeOnly,
                        squash: !noOperations && !rangeOnly && !immutableSelected,
                        rebase: !noOperations && !(range && selected > 0) && !immutableSelected,
                        abandon: !noOperations && !rangeOnly && selected < 2 && !immutableSelected,
                        undo: !git && !stale,
                        open: !empty,
                        switch: !fixed && !stale,
                        menu: true,
                      });
                    }
});

test("a refresh that checks the selection, a loading history and a pending key change no key", () => {
  const one = readTestRow({ selected: 1 }, 140);
  expect(readTestRow({ selected: 1, snapshot: { markStatus: "checking" } }, 140)).toBe(one);
  expect(readTestRow({ selected: 1, snapshot: { pendingMarkEdits: 1 } }, 140)).toBe(one);
  expect(readTestRow({ empty: true, snapshot: { historyDone: false } }, 140)).toBe(
    readTestRow({}, 140),
  );
});

test("the footer names the key a command has now, and leaves out one without a key", () => {
  const keys = new Map(DEFAULT_KEYS)
    .set("hunk.history.rebase", ["ctrl+b"])
    .set("hunk.history.squash", []);
  expect(readTestRow({}, 90, keys)).toBe(
    "m Select · i Edit summary · n New · Ctrl+B Rebase · a Abandon · u Undo · F10 Menu",
  );
});

test("inside files, Split leaves with the operations and a selected file reads Unselect", () => {
  expect(readTestRow({ files: true, facts: { isOutOfDate: true } }, 80)).toBe(
    "m Select file · h Back · F10 Menu",
  );
  const fileSelection = { focusPath: "a.txt", selected: new Set(["a.txt"]) };
  expect(
    readTestRow(
      { files: true, selected: 2, snapshot: { fileSelection } as unknown as Partial<LogSnapshot> },
      80,
    ),
  ).toBe("m Unselect file · s Split · h Back · F10 Menu");
});
