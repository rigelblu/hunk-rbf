import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { RevisionIdControl } from "./RevisionIdControl";

/** Click both ends of the id and the copy icon, and report which action each gesture reached. */
async function clickTestRevisionId(uniqueLength?: number) {
  const actions: string[] = [];
  const setup = await testRender(
    <RevisionIdControl
      displayRevision="uuwpsmww"
      revisionColor="#9bced6"
      restColor="#85819e"
      copyColor="#e0def4"
      uniqueLength={uniqueLength}
      onRevisionClick={() => actions.push("revision")}
      onShiftClick={() => actions.push("shift")}
      onMarkClick={() => actions.push("mark")}
      onCopy={() => actions.push("copy")}
    />,
    { width: 20, height: 1 },
  );
  try {
    await act(() => setup.renderOnce());
    for (const x of [0, 7, 9])
      for (const modifiers of [{}, { shift: true }, { ctrl: true }])
        await act(() => setup.mockMouse.click(x, 0, 0, { modifiers }));
    return actions;
  } finally {
    await act(async () => setup.renderer.destroy());
  }
}

test("a click on either part of a marked id does what a click on the id did", async () => {
  const id = ["revision", "shift", "mark"];
  const expected = [...id, ...id, "copy", "shift", "mark"];
  expect(await clickTestRevisionId()).toEqual(expected);
  expect(await clickTestRevisionId(3)).toEqual(expected);
});
