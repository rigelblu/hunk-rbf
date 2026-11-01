import { createNativeSessionBrokerLifecycleClock } from "@hunk/session-broker";
import type { AppBootstrap } from "../../core/bootstrap";
import { SessionBrokerClient } from "../../session/broker/brokerClient";
import { reportHunkSessionBrokerLifecycleDefect } from "../../session/broker/lifecycleDefect";
import { ReviewProducer } from "../review/producer";
import { createInitialSessionSnapshot, createSessionRegistration } from "./registration";

export interface ReviewSessionRuntime {
  hostClient: SessionBrokerClient;
  reviewProducer: ReviewProducer;
  activate(): void;
  stop(): void;
}

/** Create broker and producer resources for one independently mountable review surface. */
export function createReviewSessionRuntime(
  bootstrap: AppBootstrap,
  cwd = process.cwd(),
  { active = true }: { active?: boolean } = {},
): ReviewSessionRuntime {
  const reviewProducer = new ReviewProducer({
    files: bootstrap.changeset.files,
    sourceLabel: bootstrap.changeset.sourceLabel,
  });
  const publication = reviewProducer.getPublication();
  const lifecycleClock = createNativeSessionBrokerLifecycleClock();
  const hostClient = new SessionBrokerClient(
    createSessionRegistration(bootstrap, publication, cwd),
    createInitialSessionSnapshot(bootstrap, publication),
    { lifecycleClock, onDefect: reportHunkSessionBrokerLifecycleDefect },
  );
  let stopped = false;
  let activated = false;
  /** Start publication only after the owning repository session adopts this runtime. */
  const activate = () => {
    if (stopped || activated) return;
    activated = true;
    hostClient.start();
  };
  if (active) activate();
  return {
    hostClient,
    reviewProducer,
    activate,
    stop() {
      if (stopped) return;
      hostClient.stop();
      stopped = true;
    },
  };
}
