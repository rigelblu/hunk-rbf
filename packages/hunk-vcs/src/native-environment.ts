/** Copies native environments without sharing caller-owned maps or undefined entries. */
export type NativeEnvironment = Readonly<Record<string, string>>;

/** Captures the exact replacement environment a native child will receive. */
export function captureNativeEnvironment(
  input: Readonly<Record<string, string | undefined>>,
): NativeEnvironment {
  const copy: Record<string, string> = Object.create(null);
  for (const key of Object.keys(input)) {
    const value = input[key];
    if (typeof value === "string") copy[key] = value;
  }
  return Object.freeze(copy);
}

/** Compares effective values privately, without serializing environment contents. */
export function sameNativeEnvironment(
  expected: NativeEnvironment,
  actual: Readonly<Record<string, string | undefined>>,
): boolean {
  const keys = Object.keys(actual).filter((key) => typeof actual[key] === "string");
  return (
    keys.length === Object.keys(expected).length &&
    keys.every((key) => expected[key] === actual[key])
  );
}
