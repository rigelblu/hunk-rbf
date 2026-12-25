import { expect, test } from "bun:test";
import { supportsDescribeProfile } from "./mutationDescribeProfile";

test("Describe refuses every unqualified platform and native version", () => {
  expect(supportsDescribeProfile("0.47.1", "darwin")).toBe(true);
  for (const platform of ["linux", "win32", "freebsd"] as const)
    expect(supportsDescribeProfile("0.47.1", platform)).toBe(false);
  for (const version of ["0.46.0", "0.47.0", "0.47.2", "0.48.0", ""])
    expect(supportsDescribeProfile(version, "darwin")).toBe(false);
});
