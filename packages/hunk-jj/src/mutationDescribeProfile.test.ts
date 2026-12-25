import { expect, test } from "bun:test";
import { describeProfileId, supportsDescribeProfile } from "./mutationDescribeProfile";

test("Describe refuses every unqualified platform and native version", () => {
  for (const version of ["0.47.1", "0.48.0"]) {
    expect(supportsDescribeProfile(version, "darwin")).toBe(true);
    for (const platform of ["linux", "win32", "freebsd"] as const)
      expect(supportsDescribeProfile(version, platform)).toBe(false);
  }
  for (const version of ["0.46.0", "0.47.0", "0.47.2", "0.48.1", "0.49.0", ""])
    expect(supportsDescribeProfile(version, "darwin")).toBe(false);
});

test("each version's readings name the profile they were made under", () => {
  expect(describeProfileId("0.47.1")).toBe("jj-0.47.1/darwin/resolved-branches-v2");
  expect(describeProfileId("0.48.0")).toBe("jj-0.48.0/darwin/resolved-branches-v2");
});
