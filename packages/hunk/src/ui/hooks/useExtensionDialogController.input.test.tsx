import { expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { useKeyboard } from "@opentui/react";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { ExtensionDialog } from "../components/chrome/ExtensionDialog";
import { resolveTheme } from "../themes";
import { useExtensionDialogController } from "./useExtensionDialogController";

for (const sequence of ["entire path", "last suffix"] as const) {
  test(`extension input accepts the ${sequence} before the next render`, async () => {
    let controller!: ReturnType<typeof useExtensionDialogController>;
    const reviewGeneration = {};
    function ExtensionInputTestHarness() {
      controller = useExtensionDialogController({ reviewGeneration });
      // App's global handler owns Enter before the focused input's native submit.
      useKeyboard((key) => {
        if ((key.name === "return" || key.name === "enter") && controller.request) {
          controller.accept();
          key.preventDefault();
          key.stopPropagation();
        }
      });
      return controller.request ? (
        <ExtensionDialog
          request={controller.request}
          inputValue={controller.inputValue}
          selectedIndex={controller.selectedIndex}
          onAccept={controller.accept}
          onCancel={controller.cancel}
          onChangeInput={controller.updateInput}
          onPickOption={controller.pickOption}
          terminalWidth={140}
          terminalHeight={30}
          theme={resolveTheme("github-dark-default", "dark")}
        />
      ) : null;
    }
    const setup = await testRender(<ExtensionInputTestHarness />, { width: 140, height: 30 });
    const expected = join(tmpdir(), "hunk-snapshot-export", "review-snapshot.json");
    let answer!: Promise<string | null>;
    try {
      await act(async () => {
        await setup.renderOnce();
      });
      await act(async () => {
        answer = controller.createDialogs("probe").input({
          title: "Export review snapshot",
          initial: sequence === "last suffix" ? expected.slice(0, -1) : "",
        });
      });
      await act(async () => {
        await setup.renderOnce();
      });
      expect(setup.captureCharFrame()).toContain("Export review snapshot");
      await act(async () => {
        await setup.mockInput.typeText(sequence === "last suffix" ? "n" : expected);
        expect(setup.renderer.currentFocusedRenderable).toHaveProperty("value", expected);
        setup.mockInput.pressEnter();
      });
      expect(await answer).toBe(expected);
    } finally {
      await act(async () => setup.renderer.destroy());
    }
  });
}
