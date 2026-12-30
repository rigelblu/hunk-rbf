import { describe, expect, test } from "bun:test";
import {
  HISTORY_COMMAND_CATALOG,
  HISTORY_COMMAND_NAMES,
  historyCommandCatalogEntry,
} from "./historyCommandCatalog";

/** Verify history command identity remains canonical and collision-free. */
describe("history command catalog", () => {
  test("saved viewer is removed from commands and compatibility names", () => {
    expect(HISTORY_COMMAND_NAMES.has("hunk.history.operationResult")).toBe(false);
    expect(HISTORY_COMMAND_CATALOG.some((entry) => /Operation result/i.test(entry.title))).toBe(
      false,
    );
  });
  test("uses canonical history ids except for deliberately shared commands", () => {
    const ids = HISTORY_COMMAND_CATALOG.map((command) => command.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const command of HISTORY_COMMAND_CATALOG) {
      expect(command.id.startsWith(`hunk.${command.category}.`)).toBe(true);
      expect(command.title.length).toBeGreaterThan(0);
    }
    expect(ids).toContain("hunk.app.quit");
    expect(ids).toContain("hunk.app.toggleHelp");
    expect(ids).toContain("hunk.view.openThemeSelector");
    expect(ids).toContain("hunk.history.nextCommit");
    expect(historyCommandCatalogEntry("hunk.app.quit")?.defaultKeys).toEqual(["q", "ctrl+c"]);
  });

  test("publishes every canonical and compatibility name for cross-surface validation", () => {
    for (const command of HISTORY_COMMAND_CATALOG) {
      expect(HISTORY_COMMAND_NAMES.has(command.id)).toBe(true);
      expect(historyCommandCatalogEntry(command.id)).toBe(command);
      for (const alias of command.aliases ?? []) {
        expect(HISTORY_COMMAND_NAMES.has(alias)).toBe(true);
        expect(historyCommandCatalogEntry(alias)).toBe(command);
      }
    }
  });

  test("keeps Split a host-only unbound Commit command", () => {
    expect(historyCommandCatalogEntry("hunk.history.splitRevision")).toMatchObject({
      title: "Split revision…",
      defaultKeys: [],
      locus: "host-only",
      publicToExtensions: false,
      group: "commit",
      helpSection: "Commit",
    });
  });

  test("gives the split of selected files its own key", () => {
    expect(historyCommandCatalogEntry("hunk.history.splitFiles")).toMatchObject({
      title: "Split selected files…",
      defaultKeys: ["s"],
      locus: "host-only",
      publicToExtensions: false,
      group: "commit",
      helpSection: "Commit",
    });
  });
});
