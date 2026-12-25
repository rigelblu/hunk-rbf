#!/usr/bin/env bun
import { isMainThread, workerData } from "node:worker_threads";

if (!isMainThread && workerData?.hunkRepositoryDiscovery === true) {
  const { runDiscoveryWorker } = await import("./app/repositoryDiscovery/worker");
  await runDiscoveryWorker();
} else {
  const { runCli } = await import("./cliMain");
  await runCli(import.meta.url);
}
