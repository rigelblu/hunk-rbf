import { expect, test } from "bun:test";
import { sanitizeTerminalText } from "../../lib/terminalText";
import { fitText, wrapText } from "../lib/text";
import { questionLineRoles, questionRuns } from "./questionStyle";

/** Draw `headline` at `width` and list only the runs that carry a role, line by line. */
function drawTestQuestion(headline: string, width: number) {
  const changeIds = ["zskonqns", "uynomktk"]
    .filter((id) => headline.includes(id))
    .map((id) => ({ start: headline.indexOf(id), length: 8, uniqueLength: 2 }));
  const lines = wrapText(headline, width);
  const roles = questionLineRoles({ headline, changeIds }, lines);
  return lines.map((line, i) =>
    questionRuns(fitText(line, width, "…"), line, roles[i])
      .filter((run) => run.role)
      .map((run) => `${run.role}:${run.text}`),
  );
}

test("roles follow the verb and each change id onto whichever line they wrap to", () => {
  // Doubled blanks in a description collapse when wrapped and must not move the later id.
  const headline = 'Undo abandon commit zskonqns "sort   dates" and uynomktk "tidy"?';
  expect(drawTestQuestion(headline, 80)).toEqual([
    ["verb:Undo", "idUnique:zs", "idRest:konqns", "idUnique:uy", "idRest:nomktk"],
  ]);
  expect(drawTestQuestion(headline, 30)).toEqual([
    ["verb:Undo", "idUnique:zs", "idRest:konqns"],
    ["idUnique:uy", "idRest:nomktk"],
    [],
  ]);
});

test("a word cut across lines keeps its role on the next line", () => {
  expect(drawTestQuestion("Redo zskonqns", 6)).toEqual([
    ["verb:Redo"],
    ["idUnique:zs", "idRest:konq"],
    ["idRest:ns"],
  ]);
});

test("a truncation mark takes no role", () => {
  const roles = questionLineRoles({ headline: "Undo this" }, ["Undo this"]);
  expect(questionRuns("Und…", "Undo this", roles[0])).toEqual([
    { text: "Und", role: "verb" },
    { text: "…", role: undefined },
  ]);
});

/** Draw a provider's own `changeIds` entries at `width` and list the styled runs of all lines. */
function drawTestEntries(
  headline: string,
  changeIds: Array<{ start: number; length: number; uniqueLength: number }>,
  width = 80,
) {
  const lines = wrapText(sanitizeTerminalText(headline), width);
  const roles = questionLineRoles({ headline, changeIds }, lines);
  return lines.flatMap((line, i) =>
    questionRuns(line, line, roles[i])
      .filter((run) => run.role)
      .map((run) => `${run.role}:${run.text}`),
  );
}

test("a unique length or an id that runs past its bounds is cut to fit", () => {
  const headline = "Undo zskonqns tidy";
  expect(drawTestEntries(headline, [{ start: 5, length: 8, uniqueLength: 20 }])).toEqual([
    "verb:Undo",
    "idUnique:zskonqns",
  ]);
  expect(drawTestEntries(headline, [{ start: 5, length: 8, uniqueLength: -3 }])).toEqual([
    "verb:Undo",
    "idRest:zskonqns",
  ]);
  expect(drawTestEntries(headline, [{ start: 14, length: 99, uniqueLength: 2 }])).toEqual([
    "verb:Undo",
    "idUnique:ti",
    "idRest:dy",
  ]);
});

test("an entry with a negative or unreadable place is skipped without moving later roles", () => {
  const good = { start: 5, length: 8, uniqueLength: 2 };
  for (const bad of [
    { start: -1, length: 8, uniqueLength: 2 },
    { start: Number.NaN, length: 8, uniqueLength: 2 },
    { start: 5, length: Number.POSITIVE_INFINITY, uniqueLength: 2 },
    { start: 5, length: 0, uniqueLength: 2 },
    { start: 500, length: 8, uniqueLength: 2 },
  ])
    expect(drawTestEntries("Undo zskonqns tidy", [bad, good])).toEqual([
      "verb:Undo",
      "idUnique:zs",
      "idRest:konqns",
    ]);
});

test("overlapping and out-of-order entries are ignored", () => {
  const headline = "Undo aaaaaaaa bbbbbbbb";
  expect(
    drawTestEntries(headline, [
      { start: 14, length: 8, uniqueLength: 2 },
      { start: 5, length: 8, uniqueLength: 2 },
      { start: 16, length: 6, uniqueLength: 6 },
    ]),
  ).toEqual(["verb:Undo", "idUnique:bb", "idRest:bbbbbb"]);
  // An entry cannot repaint the verb either.
  expect(drawTestEntries(headline, [{ start: 0, length: 4, uniqueLength: 4 }])).toEqual([
    "verb:Undo",
  ]);
});

test("the verb is the first word, whatever blanks surround it", () => {
  const entry = { length: 8, uniqueLength: 2 };
  for (const headline of ["Undo\tzskonqns", "  Undo zskonqns"])
    expect(drawTestEntries(headline, [{ ...entry, start: headline.indexOf("zskonqns") }])).toEqual([
      "verb:Undo",
      "idUnique:zs",
      "idRest:konqns",
    ]);
});

test("the verb is found after control sequences that draw nothing", () => {
  const headline = "\x1b[31m\nUndo zskonqns";
  expect(
    drawTestEntries(headline, [
      { start: headline.indexOf("zskonqns"), length: 8, uniqueLength: 2 },
    ]),
  ).toEqual(["verb:Undo", "idUnique:zs", "idRest:konqns"]);
});

test("a control sequence running across two descriptions leaves later roles in place", () => {
  // The sequence opens in the first description and closes in the second, hiding the second id.
  const headline =
    'Undo commit aaaaaaaa "x \x1b]0;t" and zzkkzzkk "y\x07" and zzkkzzkk "z" of bbbbbbbb?';
  expect(
    drawTestEntries(headline, [
      { start: headline.indexOf("zzkkzzkk"), length: 8, uniqueLength: 6 },
      { start: headline.lastIndexOf("zzkkzzkk"), length: 8, uniqueLength: 2 },
      { start: headline.indexOf("bbbbbbbb"), length: 8, uniqueLength: 3 },
    ]),
  ).toEqual(["verb:Undo", "idUnique:zz", "idRest:kkzzkk", "idUnique:bbb", "idRest:bbbbb"]);
});

test("a truncation mark takes no role even where the line had the same character", () => {
  expect(questionRuns("ab…", "ab…cd", ["verb", "verb", "verb", "verb", "verb"])).toEqual([
    { text: "ab", role: "verb" },
    { text: "…", role: undefined },
  ]);
});

test("a character wrapping drops does not shift the roles after it", () => {
  // A cluster wider than the row uses the cell slicer, which drops the leading space.
  const narrow = "Redo \u200Bxxxxxxxxxxxx界 zskonqns";
  const lines = wrapText(narrow, 1);
  expect(lines.join("")).not.toContain("\u200B");
  const roles = questionLineRoles(
    {
      headline: narrow,
      changeIds: [{ start: narrow.indexOf("zskonqns"), length: 8, uniqueLength: 2 }],
    },
    lines,
  );
  expect(roles.slice(-8).map((row) => row[0])).toEqual([
    "idUnique",
    "idUnique",
    ...Array(6).fill("idRest"),
  ]);

  // The single-pass wrapper retains the same zero-width space when every cluster fits.
  const headline = "Redo \u200Bxxxxxxxxxxxx zskonqns";
  expect(wrapText(headline, 8).join("")).toContain("\u200B");
  expect(
    drawTestEntries(
      headline,
      [{ start: headline.indexOf("zskonqns"), length: 8, uniqueLength: 2 }],
      8,
    ),
  ).toEqual(["verb:Redo", "idUnique:zs", "idRest:konqns"]);
});

test("a JJ operation question keeps the unique letters after mixed terminal controls", () => {
  const headline = "Redo \x1b]0;hidden\x07\x90hidden\x9c\x9b31mzskonqns";
  expect(
    drawTestEntries(headline, [
      { start: headline.indexOf("zskonqns"), length: 8, uniqueLength: 2 },
    ]),
  ).toEqual(["verb:Redo", "idUnique:zs", "idRest:konqns"]);
});
