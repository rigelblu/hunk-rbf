import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

test("the program entrypoint runs discovery without launching the CLI", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-worker-")));
  const worker = new Worker(new URL("./main.tsx", import.meta.url), {
    workerData: { hunkRepositoryDiscovery: true, root, directories: 1 },
  });
  try {
    const [message] = await once(worker, "message");
    expect(message).toMatchObject({ kind: "done", directories: 1 });
  } finally {
    await worker.terminate();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const recovery of [false, true]) {
  test(`${recovery ? "recovery" : "initial"} selector setup failure exits once instead of retrying its broken surface`, async () => {
    const root = mkdtempSync(join(tmpdir(), "hunk-selector-failure-"));
    const childFile = join(root, "probe.ts");
    const startup = fileURLToPath(new URL("./app/startup.ts", import.meta.url));
    const selector = fileURLToPath(
      new URL("./ui/repository/runRepositorySelector.tsx", import.meta.url),
    );
    const controller = fileURLToPath(
      new URL("./app/repositoryDiscovery/controller.ts", import.meta.url),
    );
    const main = new URL("./main.tsx", import.meta.url).href;
    writeFileSync(
      childFile,
      `
import { mock } from "bun:test";
let preparation = 0;
let selection = 0;
const plan = {kind:"repository-selection", command:"diff", cwd:${JSON.stringify(root)}, input:{kind:"vcs",options:{}}};
mock.module(${JSON.stringify(startup)}, () => ({prepareStartupPlan:async()=>{if (++preparation === 2) throw new Error("selected bootstrap failed");return plan;}}));
mock.module(${JSON.stringify(controller)}, () => ({RepositoryDiscoveryController:class {},createDiscoveryDependencies:()=>({}),revalidateRepository:async()=>true}));
mock.module(${JSON.stringify(selector)}, () => ({runRepositorySelector:async()=>{
 process.stderr.write("selector attempt " + (++selection) + "\\n");
 if (selection === 3) process.exit(77);
 if (${recovery} && selection === 1) return {target:{path:${JSON.stringify(root)},canonicalPath:${JSON.stringify(root)},label:"fixture",provider:"git",providers:["git"]},results:[]};
 throw new Error("selector renderer failed");
}}));
process.argv=[process.execPath,"hunk","diff"];
await import(${JSON.stringify(main)});
`,
    );
    const child = Bun.spawn([process.execPath, childFile], {
      cwd: root,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const exited = await Promise.race([
        child.exited.then(() => true),
        Bun.sleep(3000).then(() => false),
      ]);
      expect(exited).toBe(true);
      expect(child.exitCode).toBe(1);
      const stderr = await new Response(child.stderr).text();
      expect(stderr).toContain("selector attempt");
      expect(stderr.match(/selector attempt/g)?.length).toBe(recovery ? 2 : 1);
      expect(stderr.match(/selector renderer failed/g)?.length).toBe(1);
      expect(stderr).not.toContain("selected bootstrap failed");
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      rmSync(root, { recursive: true, force: true });
    }
  });
}
