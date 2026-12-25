/**
 * Pauses repository interaction before discovery and target preparation begin.
 *
 * Review reloads, workspace writes and history candidates keep their existing owners. Those
 * owners register idempotent drains here; closing admission never suppresses the mounted
 * acknowledgments they need to finish. The retained host can resume after every drain settles,
 * while retirement permanently revokes its interaction authority.
 */
export type SessionActivityPhase = "active" | "draining" | "inactive" | "retired";

export class SessionActivity {
  private phase: SessionActivityPhase;
  private readonly listeners = new Set<() => void>();
  private readonly drains = new Map<symbol, () => void | Promise<void>>();
  private registrationVersion = 0;
  private settlement: Promise<void> | undefined;

  constructor(initialPhase: "active" | "inactive" = "active") {
    this.phase = initialPhase;
  }

  /** Read admission synchronously, including before React observes a phase change. */
  get active() {
    return this.phase === "active";
  }

  /** Return the stable phase snapshot consumed by the mounted surface. */
  getSnapshot = (): SessionActivityPhase => this.phase;

  /** Observe phase changes without owning any of the participant lifetimes. */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Join one owner's admitted work; callbacks must tolerate repeated drain rounds. */
  registerDrain(drain: () => void | Promise<void>) {
    const token = Symbol();
    this.drains.set(token, drain);
    this.registrationVersion += 1;
    return () => {
      if (this.drains.delete(token)) this.registrationVersion += 1;
    };
  }

  /** Close admission immediately and join all owners before target staging can start. */
  quiesce(): Promise<void> {
    if (this.phase === "retired") {
      return Promise.reject(new Error("The repository session has been retired."));
    }
    if (this.settlement) return this.settlement;
    this.changePhase("draining");
    const settlement = this.drainParticipants();
    this.settlement = settlement;
    const clearSettlement = () => {
      if (this.settlement === settlement) this.settlement = undefined;
    };
    void settlement.then(clearSettlement, clearSettlement);
    return settlement;
  }

  /** Activate a prepared target or resume the retained host after completed rollback. */
  activate() {
    if (this.phase === "retired") {
      throw new Error("The repository session has been retired.");
    }
    if (this.settlement) {
      throw new Error("The repository session is still finishing current work.");
    }
    this.changePhase("active");
  }

  /** Revoke interaction permanently while the existing owners finish retirement. */
  retire() {
    this.changePhase("retired");
  }

  /** Notify surfaces only after the imperative admission state has changed. */
  private changePhase(phase: SessionActivityPhase) {
    if (phase === this.phase) return;
    this.phase = phase;
    for (const listener of Array.from(this.listeners)) listener();
  }

  /** Include owners registered by an admitted completion before declaring quiescence. */
  private async drainParticipants() {
    const failures: unknown[] = [];
    for (;;) {
      const version = this.registrationVersion;
      const results = await Promise.allSettled(
        [...this.drains.values()].map((drain) => Promise.resolve().then(drain)),
      );
      for (const result of results) {
        if (result.status === "rejected") failures.push(result.reason);
      }
      if (version === this.registrationVersion) break;
    }
    if (this.phase === "draining") this.changePhase("inactive");
    if (failures.length) {
      throw new AggregateError(failures, "Could not finish current repository work.");
    }
  }
}
