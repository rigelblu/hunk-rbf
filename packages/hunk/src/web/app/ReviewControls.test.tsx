/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { FilterField } from "./ReviewControls";

test("the empty file filter explains exclusion syntax", () => {
  const html = renderToStaticMarkup(<FilterField filterText="" onFilterChange={() => {}} />);
  expect(html).toContain('placeholder="text; !text excludes"');
});
