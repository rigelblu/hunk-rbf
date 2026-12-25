import { expect, test } from "bun:test";
import { supportsDescribeProfile } from "./mutationDescribeProfile";

test("Describe refuses every unqualified platform and native version", () => {
  expect(supportsDescribeProfile("0.46.0", "darwin")).toBe(true);
  for (const platform of ["linux", "win32", "freebsd"] as const)
    expect(supportsDescribeProfile("0.46.0", platform)).toBe(false);
  for (const version of ["0.45.0", "0.46.1", "0.47.0", ""])
    expect(supportsDescribeProfile(version, "darwin")).toBe(false);
});
