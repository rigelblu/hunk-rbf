import { expect, spyOn, test } from "bun:test";
import type { ComponentProps, ReactElement } from "react";
import { prepareDocumentBrowser } from "../../app/documents/bootstrap";
import {
  resolveSystemAppearanceMode,
  subscribeToSystemAppearanceMode,
} from "../../core/theme/systemAppearance";
import type { HunkSessionHost } from "../session/HunkSessionHost";
import * as runner from "../session/runHunkSession";
import { runDocumentBrowser } from "./runDocumentBrowser";

test("the document runner supplies the system appearance source to the host", async () => {
  const bootstrap = await prepareDocumentBrowser({
    kind: "open",
    path: import.meta.path,
    options: {},
  });
  const run = spyOn(runner, "runHunkSession").mockImplementation(async ({ render }) => {
    const host = render({
      externalQuitSignal: new AbortController().signal,
      finish: () => undefined,
      claimInterrupt: () => () => undefined,
    }) as ReactElement<ComponentProps<typeof HunkSessionHost>>;
    expect(host.props.systemAppearanceResolver).toBe(resolveSystemAppearanceMode);
    expect(host.props.systemAppearanceSubscriber).toBe(subscribeToSystemAppearanceMode);
    return undefined;
  });

  try {
    await runDocumentBrowser(bootstrap);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    run.mockRestore();
  }
});
