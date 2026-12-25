import { expect, test } from "bun:test";
import { persistedViewPreferencesFromOptions } from "../run/config";
import { createInteractiveSessionInitialization } from "./initialization";

test("keeps a theme picked before a repository switch", () => {
  const viewPreferences = persistedViewPreferencesFromOptions({});
  const picked = createInteractiveSessionInitialization({
    theme: { sessionThemeId: "dracula" },
    viewPreferences,
  });
  expect(picked.theme.sessionThemeId).toBe("dracula");
  const unpicked = createInteractiveSessionInitialization({ theme: {}, viewPreferences });
  expect("sessionThemeId" in unpicked.theme).toBe(false);
});
