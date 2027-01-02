/** One native idle wait per scroll. Only the latest snapshot stays reachable while it waits. */
export function createDeferredListUpdate<T>(
  waitForIdle: () => Promise<void>,
  commit: (items: T) => void,
) {
  let pending: T | undefined;
  let waiting = false;
  const flush = () => {
    waiting = false;
    const latest = pending;
    pending = undefined;
    if (latest !== undefined) commit(latest);
  };
  const cancel = () => {
    pending = undefined;
  };
  return (items: T) => {
    pending = items;
    if (!waiting) {
      waiting = true;
      void waitForIdle().then(flush, flush);
    }
    return cancel;
  };
}
