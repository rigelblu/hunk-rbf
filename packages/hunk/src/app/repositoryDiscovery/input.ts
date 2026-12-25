/** Retain invocation-owned piped notes across selected-startup recovery without granting filesystem access. */
export function createAgentContextStdinReader(
  stream: () => ReadableStream<Uint8Array>,
  signal: AbortSignal,
): () => Promise<string> {
  let pending: Promise<string> | undefined;
  return () =>
    (pending ??= (async () => {
      signal.throwIfAborted();
      const reader = stream().getReader();
      const abort = () => {
        void reader.cancel(signal.reason).catch(() => undefined);
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      try {
        const decoder = new TextDecoder();
        let text = "";
        for (;;) {
          const chunk = await reader.read();
          signal.throwIfAborted();
          if (chunk.done) return text + decoder.decode();
          text += decoder.decode(chunk.value, { stream: true });
        }
      } finally {
        signal.removeEventListener("abort", abort);
        reader.releaseLock();
      }
    })());
}
