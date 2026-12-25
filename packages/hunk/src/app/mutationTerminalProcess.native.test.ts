import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHandedOverMutationProcess } from "./mutationTerminalProcess";

const unixTest = process.platform === "win32" ? test.skip : test;
/**
 * Bun reports only 0 or 1, and on Linux 1 is a normal close, so Linux injects 2: a status Bun
 * never sends, which keeps the read-error path covered there.
 */
const READ_ERROR_STATUS = process.platform === "linux" ? 2 : 1;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

for (const mode of ["delayed", "missing", "read-error"] as const)
  unixTest(
    `original PTY ${mode} keeps a truthful terminal outcome and retries only that receipt`,
    async () => {
      const spawn = Bun.spawn;
      let forwardExit: (() => void) | undefined;
      let originalReceipt: (() => Promise<boolean>) | undefined;
      let terminalStarts = 0;
      const start = spyOn(Bun, "spawn").mockImplementation(((...args: unknown[]) => {
        const [command, options] = args as [
          unknown,
          { terminal?: Bun.TerminalOptions | Bun.Terminal } | undefined,
        ];
        const terminal = options?.terminal;
        if (!terminal || terminal instanceof Bun.Terminal) return Reflect.apply(spawn, Bun, args);
        terminalStarts++;
        const exit = terminal.exit;
        return Reflect.apply(spawn, Bun, [
          command,
          {
            ...options,
            terminal: {
              ...terminal,
              exit: (owner: Bun.Terminal, status: number, signal: string | null) => {
                forwardExit = () =>
                  exit?.(owner, mode === "read-error" ? READ_ERROR_STATUS : status, signal);
                if (mode === "read-error") forwardExit();
              },
            },
          },
        ]);
      }) as typeof Bun.spawn);
      try {
        const result = await runHandedOverMutationProcess(
          {
            executable: process.execPath,
            args: ["-e", "process.exit(0)"],
            cwd: process.cwd(),
            terminal: "handed-over",
          },
          new AbortController().signal,
          undefined,
          {
            onUnsettled: (receipt) => {
              originalReceipt = receipt;
            },
          },
        );
        expect(result).toMatchObject({ started: true, exitCode: 0, terminalRestored: false });
        expect(originalReceipt).toBeDefined();
        // The command's group is gone, so Hunk closes its side without waiting for the other one.
        if (mode === "delayed") forwardExit!();
        expect(await originalReceipt!()).toBe(true);
        expect(terminalStarts).toBe(1);
      } finally {
        forwardExit?.();
        await originalReceipt?.();
        start.mockRestore();
      }
    },
    10_000,
  );

// macOS revokes a terminal when its session's leader exits, so there nobody can hold it open.
const linuxTest = process.platform === "linux" ? test : test.skip;
linuxTest(
  "a program that left the command's group can't keep the terminal, and its old id is never signalled again",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "hunk-terminal-detached-"));
    roots.push(root);
    const pidFile = join(root, "detached");
    // A shell, not Bun: the suite's --no-orphans reaches a Bun command, which would end the program.
    // The program has a session of its own once it left the command's group; before that it would be
    // stopped with it.
    const script = `setsid sleep 30 &
printf %s "$!" > "$1"
until [ "$(cut -d " " -f 6 "/proc/$!/stat")" = "$!" ]; do sleep 0.01; done`;
    let receipt: (() => Promise<boolean>) | undefined;
    const kill = spyOn(process, "kill");
    try {
      const result = await runHandedOverMutationProcess(
        {
          executable: "sh",
          args: ["-c", script, "sh", pidFile],
          cwd: root,
          terminal: "handed-over",
        },
        new AbortController().signal,
        undefined,
        { onUnsettled: (settle) => (receipt = settle) },
      );
      expect(result).toMatchObject({ started: true, exitCode: 0, terminalRestored: false });
      expect(processExists(Number(readFileSync(pidFile, "utf8")))).toBe(true);
      kill.mockClear();
      expect(await receipt!()).toBe(true);
      expect(await receipt!()).toBe(true);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
      if (existsSync(pidFile))
        try {
          process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
        } catch {
          // It ended with its terminal.
        }
    }
  },
  10_000,
);

unixTest("a key or a resize after the editor closed its terminal can't end Hunk", async () => {
  const refuse = () => {
    throw new Error("Terminal is closed");
  };
  const write = spyOn(Bun.Terminal.prototype, "write").mockImplementation(refuse);
  const resize = spyOn(Bun.Terminal.prototype, "resize").mockImplementation(refuse);
  try {
    const running = runHandedOverMutationProcess(
      {
        executable: process.execPath,
        args: ["-e", "await Bun.sleep(200)"],
        cwd: process.cwd(),
        terminal: "handed-over",
      },
      new AbortController().signal,
    );
    expect(() => process.stdin.emit("data", Buffer.from("x"))).not.toThrow();
    expect(() => process.stdout.emit("resize")).not.toThrow();
    expect(write).toHaveBeenCalledTimes(1);
    expect(resize).toHaveBeenCalledTimes(1);
    expect(await running).toMatchObject({ exitCode: 0, terminalRestored: true });
  } finally {
    write.mockRestore();
    resize.mockRestore();
  }
});

/** Check process existence without signalling unrelated processes. */
function processExists(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

for (const mode of ["cancel", "normal-exit"] as const)
  unixTest(
    `owned terminal group settles a child forked during ${mode}`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "hunk-terminal-group-"));
      roots.push(root);
      const script = join(root, "command.mjs");
      const ready = join(root, "ready");
      const child = join(root, "child");
      writeFileSync(
        script,
        `import {writeFileSync} from 'node:fs';
    function fork() { const child = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(30000)'], {stdin:'ignore',stdout:'ignore',stderr:'ignore'}); writeFileSync(${JSON.stringify(child)}, String(child.pid)); process.exit(0); }
    ${mode === "cancel" ? "process.on('SIGTERM', fork);" : "setTimeout(fork, 100);"}
    writeFileSync(${JSON.stringify(ready)}, 'ready'); setInterval(()=>{}, 1000);`,
      );
      const abort = new AbortController();
      const running = runHandedOverMutationProcess(
        { executable: process.execPath, args: [script], cwd: root, terminal: "handed-over" },
        abort.signal,
      );
      const deadline = Date.now() + 3000;
      while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(10);
      expect(existsSync(ready)).toBe(true);
      if (mode === "cancel") abort.abort();
      const result = await running;
      expect(result).toMatchObject({
        started: true,
        terminalRestored: true,
        wasInterrupted: mode === "cancel",
      });
      expect(existsSync(child)).toBe(true);
      expect(processExists(Number(readFileSync(child, "utf8")))).toBe(false);
    },
    10000,
  );

for (const mode of ["caught", "then-abort"] as const)
  unixTest(`attributes requested SIGINT when ${mode}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "hunk-terminal-interrupt-"));
    roots.push(root);
    const script = join(root, "command.mjs");
    const ready = join(root, "ready");
    const caught = join(root, "caught");
    writeFileSync(
      script,
      `import {writeFileSync} from 'node:fs';
       process.on('SIGINT', () => {
         writeFileSync(${JSON.stringify(caught)}, 'caught');
         ${mode === "caught" ? "process.exit(7);" : ""}
       });
       process.on('SIGTERM', () => {});
       writeFileSync(${JSON.stringify(ready)}, String(process.pid));
       setInterval(() => {}, 1000);`,
    );
    const abort = new AbortController();
    let interrupt: (() => void) | undefined;
    const running = runHandedOverMutationProcess(
      { executable: process.execPath, args: [script], cwd: root, terminal: "handed-over" },
      abort.signal,
      (handler) => {
        interrupt = handler;
      },
    );
    try {
      const deadline = Date.now() + 3000;
      while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(10);
      expect(existsSync(ready)).toBe(true);
      interrupt!();
      while (!existsSync(caught) && Date.now() < deadline) await Bun.sleep(10);
      expect(existsSync(caught)).toBe(true);
      if (mode === "then-abort") abort.abort();
      expect(await running).toMatchObject({
        started: true,
        ...(mode === "caught" ? { exitCode: 7, signal: null } : {}),
        wasInterrupted: true,
        terminalRestored: true,
      });
      expect(processExists(Number(readFileSync(ready, "utf8")))).toBe(false);
    } finally {
      abort.abort();
      if (existsSync(ready)) {
        try {
          process.kill(-Number(readFileSync(ready, "utf8")), "SIGKILL");
        } catch {
          // The runner already settled the owned fixture group.
        }
      }
      await running;
    }
  });

unixTest(
  "PTY close failure retains a started successful command and prevents input restoration",
  async () => {
    let settleOriginal: (() => Promise<boolean>) | undefined;
    const close = Bun.Terminal.prototype.close;
    const failure = spyOn(Bun.Terminal.prototype, "close").mockImplementation(
      function (this: Bun.Terminal) {
        close.call(this);
        throw new Error("test PTY close failure");
      },
    );
    try {
      const result = await runHandedOverMutationProcess(
        {
          executable: process.execPath,
          args: ["-e", "process.exit(0)"],
          cwd: process.cwd(),
          terminal: "handed-over",
        },
        new AbortController().signal,
        undefined,
        {
          onUnsettled: (settle) => {
            settleOriginal = settle;
          },
        },
      );
      expect(result).toMatchObject({ started: true, exitCode: 0, terminalRestored: false });
      expect(result.text).toContain("test PTY close failure");
      expect(settleOriginal).toBeDefined();
      expect(await settleOriginal!()).toBe(false);
    } finally {
      failure.mockRestore();
    }
    expect(await settleOriginal!()).toBe(true);
  },
);

unixTest(
  "a denied early stop stays owned until final settlement proves the terminal group empty",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "hunk-terminal-permission-"));
    roots.push(root);
    const ready = join(root, "ready");
    const script = join(root, "command.mjs");
    writeFileSync(
      script,
      `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(ready)},String(process.pid)); setInterval(()=>{},1000);`,
    );
    const abort = new AbortController();
    const realKill = process.kill.bind(process);
    const running = runHandedOverMutationProcess(
      { executable: process.execPath, args: [script], cwd: root, terminal: "handed-over" },
      abort.signal,
    );
    let kill: ReturnType<typeof spyOn<typeof process, "kill">> | undefined;
    let denied = false;
    try {
      const deadline = Date.now() + 3000;
      while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(10);
      expect(existsSync(ready)).toBe(true);
      const pid = Number(readFileSync(ready, "utf8"));
      kill = spyOn(process, "kill").mockImplementation((target, signal) => {
        if (target === -pid && signal === "SIGTERM" && !denied) {
          denied = true;
          throw Object.assign(new Error("test early stop EPERM"), { code: "EPERM" });
        }
        return realKill(target, signal);
      });
      abort.abort();
      const result = await running;
      expect(denied).toBe(true);
      expect(result).toMatchObject({ started: true, wasInterrupted: true, terminalRestored: true });
      expect(processExists(pid)).toBe(false);
    } finally {
      kill?.mockRestore();
      abort.abort();
      await running;
    }
  },
);

unixTest(
  "a later permission failure cannot erase a different early terminal stop error",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "hunk-terminal-signal-error-"));
    roots.push(root);
    const ready = join(root, "ready");
    const script = join(root, "command.mjs");
    writeFileSync(
      script,
      `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(ready)},String(process.pid)); await Bun.sleep(600);`,
    );
    const abort = new AbortController();
    const realKill = process.kill.bind(process);
    const running = runHandedOverMutationProcess(
      { executable: process.execPath, args: [script], cwd: root, terminal: "handed-over" },
      abort.signal,
    );
    let kill: ReturnType<typeof spyOn<typeof process, "kill">> | undefined;
    try {
      const deadline = Date.now() + 3000;
      while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(10);
      expect(existsSync(ready)).toBe(true);
      const pid = Number(readFileSync(ready, "utf8"));
      kill = spyOn(process, "kill").mockImplementation((target, signal) => {
        if (target === -pid && signal === "SIGTERM")
          throw Object.assign(new Error("first stop EIO"), { code: "EIO" });
        if (target === -pid && signal === "SIGKILL")
          throw Object.assign(new Error("later stop EPERM"), { code: "EPERM" });
        return realKill(target, signal);
      });
      abort.abort();
      const result = await running;
      expect(result).toMatchObject({
        started: true,
        wasInterrupted: true,
        terminalRestored: false,
      });
      expect(result.text).toContain("first stop EIO");
      expect(processExists(pid)).toBe(false);
    } finally {
      kill?.mockRestore();
      abort.abort();
      await running;
    }
  },
);

/**
 * Press Ctrl+C on a handed-over command whose process-group SIGINT `refuse` turns away with EPERM,
 * then check the run still settles, restores the terminal and lets no error escape.
 */
async function expectRefusedInterruptSettlesTest(refuse: (realKill: typeof process.kill) => never) {
  const root = mkdtempSync(join(tmpdir(), "hunk-terminal-interrupt-eperm-"));
  roots.push(root);
  const ready = join(root, "ready");
  const script = join(root, "command.mjs");
  writeFileSync(
    script,
    `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(ready)},String(process.pid)); await Bun.sleep(600);`,
  );
  const escaped: unknown[] = [];
  const onEscape = (error: unknown) => escaped.push(error);
  process.on("uncaughtException", onEscape);
  process.on("unhandledRejection", onEscape);
  const dataListeners = process.stdin.listenerCount("data");
  const resizeListeners = process.stdout.listenerCount("resize");
  const wasRaw = Boolean(process.stdin.isRaw);
  const realKill = process.kill.bind(process);
  let interrupt: (() => void) | undefined;
  const running = runHandedOverMutationProcess(
    { executable: process.execPath, args: [script], cwd: root, terminal: "handed-over" },
    new AbortController().signal,
    (handler) => {
      interrupt = handler;
    },
  );
  let kill: ReturnType<typeof spyOn<typeof process, "kill">> | undefined;
  let refusal: NodeJS.ErrnoException | undefined;
  try {
    const deadline = Date.now() + 3000;
    while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(10);
    expect(existsSync(ready)).toBe(true);
    const pid = Number(readFileSync(ready, "utf8"));
    kill = spyOn(process, "kill").mockImplementation((target, signal) => {
      if (target === -pid && signal === "SIGINT") {
        try {
          return refuse(realKill);
        } catch (error) {
          refusal = error as NodeJS.ErrnoException;
          throw error;
        }
      }
      return realKill(target, signal);
    });
    expect(() => interrupt!()).not.toThrow();
    expect(refusal?.code).toBe("EPERM");
    const result = await running;
    expect(result).toMatchObject({ started: true, wasInterrupted: true, terminalRestored: true });
    expect(processExists(pid)).toBe(false);
    expect(process.stdin.listenerCount("data")).toBe(dataListeners);
    expect(process.stdout.listenerCount("resize")).toBe(resizeListeners);
    expect(Boolean(process.stdin.isRaw)).toBe(wasRaw);
    await Bun.sleep(20);
    expect(escaped).toEqual([]);
  } finally {
    kill?.mockRestore();
    process.off("uncaughtException", onEscape);
    process.off("unhandledRejection", onEscape);
    await running;
  }
}

unixTest("Ctrl+C settles when signalling the handed-over group throws EPERM", () =>
  expectRefusedInterruptSettlesTest(() => {
    throw Object.assign(new Error("EPERM"), { code: "EPERM" });
  }),
);

/**
 * Whether probing pid 1 (launchd on macOS, init on Linux) is a real kernel EPERM here. Root, or a
 * PID namespace whose pid 1 this user owns, may signal it, so the real-refusal case cannot run.
 */
function kernelRefusesPidOneTest() {
  if (process.platform === "win32" || process.getuid?.() === 0) return false;
  try {
    process.kill(1, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

(kernelRefusesPidOneTest() ? test : test.skip)(
  "Ctrl+C settles when the kernel refuses to signal the handed-over group",
  () =>
    expectRefusedInterruptSettlesTest((realKill) => {
      realKill(1, 0);
      throw new Error("pid 1 accepted the probe");
    }),
);
