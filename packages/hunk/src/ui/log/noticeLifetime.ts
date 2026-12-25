/** How long a history notice stays on screen unless `HUNK_TEST_HISTORY_NOTICE_MS` overrides it. */
const DEFAULT_HISTORY_NOTICE_MS = 2500;

/**
 * Returns how long a history notice stays on screen, in milliseconds.
 * The controller's status notice and the app's transient notice both read it, so they expire
 * together. `HUNK_TEST_HISTORY_NOTICE_MS` exists only for PTY tests, which hold a notice up
 * while they act on the screen.
 */
export function historyNoticeLifetimeMs(env: NodeJS.ProcessEnv = process.env) {
  const override = Number(env.HUNK_TEST_HISTORY_NOTICE_MS);
  return Number.isFinite(override) && override > 0 ? override : DEFAULT_HISTORY_NOTICE_MS;
}
