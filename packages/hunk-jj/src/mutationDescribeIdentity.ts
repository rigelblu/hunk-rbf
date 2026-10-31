/** Distinguishes an attested original branch from an unrelated literal physical reference. */
export function describeBranchIdentity(
  correspondence: ReadonlyMap<string, string>,
  revisionId: string,
): readonly ["mapped" | "physical", string] {
  const original = correspondence.get(revisionId);
  return original === undefined ? ["physical", revisionId] : ["mapped", original];
}
