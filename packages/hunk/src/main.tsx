#!/usr/bin/env bun
import { takeProgramResumeToken } from "./core/process/programResume";
import { startBunChildrenFromProcessEnv } from "./core/process/spawnEnvironment";
import { isMainThread, workerData } from "node:worker_threads";

if (!isMainThread && workerData?.hunkRepositoryDiscovery === true) {
  const { runDiscoveryWorker } = await import("./app/repositoryDiscovery/worker");
  await runDiscoveryWorker();
} else {
  // Bun looks its own path up at the first read. On Linux that is "… (deleted)" once a new build is
  // installed over this one, and Hunk starts its daemon and restarts itself from that path.
  void process.execPath;
  const programResumeToken = takeProgramResumeToken();
  if (programResumeToken) startBunChildrenFromProcessEnv();
  const { runCli } = await import("./cliMain");
  await runCli(import.meta.url, programResumeToken);
}
