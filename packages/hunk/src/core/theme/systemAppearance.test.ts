import { describe, expect, test } from "bun:test";
import {
  resolveSystemAppearanceMode,
  subscribeToSystemAppearanceMode,
  type SystemAppearanceCommandResult,
} from "./systemAppearance";

/** Build one deterministic macOS preference-command result. */
function createCommandResult(
  overrides: Partial<SystemAppearanceCommandResult> = {},
): SystemAppearanceCommandResult {
  return {
    signal: null,
    status: 0,
    stderr: "",
    stdout: "Dark\n",
    ...overrides,
  };
}

describe("resolveSystemAppearanceMode", () => {
  test("maps the macOS Dark and omitted Light preferences", () => {
    expect(
      resolveSystemAppearanceMode({
        platform: "darwin",
        readMacOSAppearance: () => createCommandResult(),
      }),
    ).toBe("dark");
    expect(
      resolveSystemAppearanceMode({
        platform: "darwin",
        readMacOSAppearance: () =>
          createCommandResult({
            status: 1,
            stderr:
              "The domain/default pair of (kCFPreferencesAnyApplication, AppleInterfaceStyle) does not exist\n",
            stdout: "",
          }),
      }),
    ).toBe("light");
  });

  test("returns no authority for non-macOS or unclassified results", () => {
    expect(resolveSystemAppearanceMode({ platform: "linux" })).toBeNull();
    expect(
      resolveSystemAppearanceMode({
        platform: "darwin",
        readMacOSAppearance: () => createCommandResult({ status: 2, stdout: "" }),
      }),
    ).toBeNull();
  });

  test("maps the current macOS missing-key diagnostic to Light", () => {
    expect(
      resolveSystemAppearanceMode({
        platform: "darwin",
        readMacOSAppearance: () =>
          createCommandResult({
            status: 1,
            stdout: "",
            stderr:
              "Error: Could not find key 'AppleInterfaceStyle' in domain 'kCFPreferencesAnyApplication'.\n",
          }),
      }),
    ).toBe("light");
  });

  for (const [name, overrides] of [
    [
      "wrong key",
      { stderr: "Error: Could not find key 'OtherKey' in domain 'kCFPreferencesAnyApplication'." },
    ],
    [
      "wrong domain",
      { stderr: "Error: Could not find key 'AppleInterfaceStyle' in domain 'other.domain'." },
    ],
    ["unrelated failure", { stderr: "Permission denied" }],
    ["nonempty stdout", { stdout: "unexpected" }],
    ["wrong status", { status: 2 }],
    ["timeout", { error: new Error("spawnSync timed out") }],
    ["signal", { signal: "SIGTERM" }],
    ["missing status", { status: null }],
  ] satisfies Array<[string, Partial<SystemAppearanceCommandResult>]>) {
    test(`does not treat ${name} as native Light authority`, () => {
      expect(
        resolveSystemAppearanceMode({
          platform: "darwin",
          readMacOSAppearance: () =>
            createCommandResult({
              status: 1,
              stdout: "",
              stderr:
                "Error: Could not find key 'AppleInterfaceStyle' in domain 'kCFPreferencesAnyApplication'.\n",
              ...(overrides as Partial<SystemAppearanceCommandResult>),
            }),
        }),
      ).toBeNull();
    });
  }
});

describe("subscribeToSystemAppearanceMode", () => {
  test("emits one debounced global-preference change", async () => {
    let listener: (eventType: string, filename: string | Buffer | null) => void = () => undefined;
    let closeCalls = 0;
    const received: string[] = [];
    const subscription = subscribeToSystemAppearanceMode((mode) => received.push(mode), {
      debounceMs: 0,
      platform: "darwin",
      resolveAppearance: () => "dark",
      watchPreferences: (_directory, nextListener) => {
        listener = nextListener;
        return {
          close: () => {
            closeCalls += 1;
          },
          on() {
            return this as never;
          },
        };
      },
    });

    listener("change", "unrelated.plist");
    listener("change", ".GlobalPreferences.plist");
    listener("rename", ".GlobalPreferences.plist");
    await Bun.sleep(5);

    expect(received).toEqual(["dark"]);
    subscription.dispose();
    subscription.dispose();
    expect(closeCalls).toBe(1);
  });
});
