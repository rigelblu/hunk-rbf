/**
 * Tell whether the inline summary editor is open, by its heading. The heading has a line to itself;
 * the row of keys under ordinary history names Edit summary too.
 */
export function isEditingSummary(text: string) {
  return /^\s*Edit summary\s*$/mu.test(text);
}
