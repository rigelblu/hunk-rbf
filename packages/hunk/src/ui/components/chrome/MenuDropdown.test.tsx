import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act, useEffect, useState } from "react";
import { useMenuController } from "../../hooks/useMenuController";
import { resolveTheme } from "../../themes";
import { MenuDropdown } from "./MenuDropdown";
import type { MenuEntry } from "./menu";

/** Mount the real menu and controller with enough commands to overflow a short terminal. */
async function createTestMenu(wrapped = false, initialHeight = 12, disabledTail = false) {
  const chosen: string[] = [];
  let outerScroll = 0;
  let resizeHeight!: (height: number) => void;
  let controller!: ReturnType<typeof useMenuController>;
  const entries: MenuEntry[] = Array.from({ length: disabledTail ? 5 : 15 }, (_, index) => ({
    kind: "item",
    label: `Item ${index}${wrapped ? " abcdefghijklmnopqrstuvwxyz" : ""}`,
    action: () => chosen.push(`Item ${index}`),
  }));
  if (disabledTail)
    entries.push(
      { kind: "separator" },
      {
        kind: "item",
        label: "Unavailable A",
        disabled: true,
        action: () => chosen.push("disabled A"),
      },
      {
        kind: "item",
        label: "Unavailable B",
        disabled: true,
        action: () => chosen.push("disabled B"),
      },
    );
  /** Supply the same focus-request and hover paths as both production surfaces. */
  function TestMenu() {
    const [height, setHeight] = useState(initialHeight);
    resizeHeight = setHeight;
    const menu = useMenuController({ commit: entries });
    controller = menu;
    useEffect(() => {
      menu.openMenu("commit");
    }, []);
    return (
      <box
        onMouseScroll={() => {
          outerScroll++;
        }}
        style={{ width: 32, height }}
      >
        {menu.activeMenuId && menu.activeMenuSpec ? (
          <MenuDropdown
            activeMenuId={menu.activeMenuId}
            activeMenuEntries={menu.activeMenuEntries}
            activeMenuItemIndex={menu.activeMenuItemIndex}
            focusRequest={menu.menuFocusRequest}
            activeMenuSpec={{ ...menu.activeMenuSpec, left: 1 }}
            activeMenuWidth={30}
            terminalWidth={32}
            terminalHeight={height}
            theme={resolveTheme("nord", "dark")}
            onHoverItem={menu.setActiveMenuItemIndex}
            onSelectItem={(entry) => entry.action()}
          />
        ) : null}
      </box>
    );
  }
  const setup = await testRender(<TestMenu />, { width: 32, height: initialHeight });
  await act(async () => {
    await setup.renderOnce();
  });
  return {
    setup,
    chosen,
    controller: () => controller,
    outerScroll: () => outerScroll,
    resize: async (height: number) => {
      await act(async () => {
        resizeHeight(height);
        setup.resize(32, height);
      });
    },
  };
}

for (const wrapped of [false, true])
  test(`overflow menu keeps ${wrapped ? "wrapped" : "ordinary"} commands under the pointer`, async () => {
    const f = await createTestMenu(wrapped);
    try {
      const before = f.setup.captureCharFrame();
      const target = wrapped ? "Item 4" : "Item 7";
      const row = before.split("\n").findIndex((line) => line.includes(target));
      expect(row).toBeGreaterThan(0);
      await act(async () => {
        await f.setup.mockMouse.moveTo(6, row);
      });
      await act(async () => {
        await f.setup.renderOnce();
      });
      expect(f.setup.captureCharFrame()).toBe(before);
      await act(async () => {
        await f.setup.mockMouse.click(6, row);
      });
      expect(f.chosen).toEqual([target]);
    } finally {
      f.setup.renderer.destroy();
    }
  });

test("overflow menu wheel stays bounded and does not scroll its surrounding surface", async () => {
  const f = await createTestMenu();
  try {
    await act(async () => {
      for (let index = 0; index < 20; index++) await f.setup.mockMouse.scroll(6, 5, "down");
    });
    await act(async () => {
      await f.setup.renderOnce();
    });
    const bottom = f.setup.captureCharFrame();
    expect(bottom).toContain("Item 14");
    expect(bottom).not.toContain("Item 0");
    expect(f.outerScroll()).toBe(0);
    const row = bottom.split("\n").findIndex((line) => line.includes("Item 14"));
    await act(async () => {
      await f.setup.mockMouse.moveTo(6, row);
    });
    await act(async () => {
      await f.setup.mockMouse.click(6, row);
    });
    expect(f.chosen).toEqual(["Item 14"]);
    await act(async () => {
      for (let index = 0; index < 20; index++) await f.setup.mockMouse.scroll(6, 5, "up");
    });
    await act(async () => {
      await f.setup.renderOnce();
    });
    expect(f.setup.captureCharFrame()).toContain("Item 0");
    expect(f.setup.captureCharFrame()).not.toContain("Item 14");
    expect(f.outerScroll()).toBe(0);
  } finally {
    f.setup.renderer.destroy();
  }
});

test("a wheel burst keeps the command it just selected while that command stays visible", async () => {
  const f = await createTestMenu();
  try {
    await act(async () => {
      for (const direction of ["down", "down", "up"] as const)
        await f.setup.mockMouse.scroll(6, 5, direction);
    });
    expect(f.controller().activeMenuItemIndex).toBe(2);
  } finally {
    f.setup.renderer.destroy();
  }
});

test("keyboard navigation still reveals commands after pointer selection and wheel scrolling", async () => {
  const f = await createTestMenu();
  try {
    const request = f.controller().menuFocusRequest;
    await act(async () => {
      f.controller().setActiveMenuItemIndex(7);
    });
    expect(f.controller().menuFocusRequest).toBe(request);
    await act(async () => {
      f.controller().moveMenuItem(1);
    });
    expect(f.controller().menuFocusRequest).not.toBe(request);
    await act(async () => {
      for (let index = 0; index < 6; index++) f.controller().moveMenuItem(1);
    });
    await act(async () => {
      await f.setup.renderOnce();
    });
    expect(f.controller().activeMenuItemIndex).toBe(14);
    expect(f.setup.captureCharFrame()).toContain("Item 14");
  } finally {
    f.setup.renderer.destroy();
  }
});

test("resizing a scrolled menu keeps the active pointer command visible for Enter", async () => {
  const f = await createTestMenu();
  try {
    await act(async () => {
      for (let index = 0; index < 8; index++) await f.setup.mockMouse.scroll(6, 5, "down");
    });
    await act(async () => {
      await f.setup.renderOnce();
    });
    const target = `Item ${f.controller().activeMenuItemIndex}`;
    expect(f.setup.captureCharFrame()).toContain(target);
    await f.resize(6);
    await act(async () => {
      await f.setup.renderOnce();
    });
    const frame = f.setup.captureCharFrame();
    await act(async () => {
      f.controller().activateCurrentMenuItem();
    });
    expect(frame).toContain(target);
    expect(f.chosen).toEqual([target]);
  } finally {
    f.setup.renderer.destroy();
  }
});

for (const route of ["wheel", "keyboard"])
  test(`disabled-only menu ignores Enter and restores selection through ${route}`, async () => {
    const f = await createTestMenu(false, 6, true);
    try {
      await act(async () => {
        for (let index = 0; index < 12; index++) await f.setup.mockMouse.scroll(6, 3, "down");
      });
      await act(async () => {
        await f.setup.renderOnce();
      });
      const disabled = f.setup.captureCharFrame();
      expect(disabled).toContain("Unavailable A");
      expect(disabled).toContain("Unavailable B");
      expect(disabled).not.toContain("Item 4");
      await act(async () => {
        f.controller().activateCurrentMenuItem();
      });
      expect(f.chosen).toEqual([]);
      await act(async () => {
        if (route === "wheel") await f.setup.mockMouse.scroll(6, 3, "up");
        else f.controller().moveMenuItem(-1);
      });
      await act(async () => {
        await f.setup.renderOnce();
      });
      expect(f.controller().activeMenuItemIndex).toBe(4);
      expect(f.setup.captureCharFrame()).toContain("Item 4");
      await act(async () => {
        f.controller().activateCurrentMenuItem();
      });
      expect(f.chosen).toEqual(["Item 4"]);
    } finally {
      f.setup.renderer.destroy();
    }
  });
