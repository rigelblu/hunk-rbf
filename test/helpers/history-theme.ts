/**
 * The raw colors history reads from one light and one dark rose-pine theme, so a test can pin what
 * each part draws without reading anyone's config.
 */
export const TEST_LIGHT_HISTORY_THEME = {
  id: "test-dawn",
  base: "rose-pine-dawn",
  background: "#faf4ed",
  selectedHunk: "#dad4d3",
  fileRenamed: "#9fceaa",
  muted: "#797593",
  text: "#575279",
  noteBorder: "#c3d7db",
  addedSignColor: "#9fceaa",
  lineNumberFg: "#b4adb8",
  accent: "#56949f",
};

export const TEST_DARK_HISTORY_THEME = {
  id: "test-moon",
  base: "rose-pine-moon",
  background: "#232136",
  selectedHunk: "#4f4b66",
  fileRenamed: "#9bced6",
  muted: "#85819e",
  text: "#e0def4",
  noteBorder: "#435255",
  addedSignColor: "#5cc1a3",
  lineNumberFg: "#6b697d",
  accent: "#9bced6",
};
