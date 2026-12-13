import { flushSync } from "react-dom";

type ResizeCallback = (entries: readonly ResizeObserverEntry[]) => void;

interface Subscription {
  readonly callback: ResizeCallback;
  active: boolean;
}

interface Pool {
  readonly observer: ResizeObserver;
  readonly owner: typeof globalThis;
  count: number;
}

interface Target {
  readonly subscriptions: Set<Subscription>;
  pool: Pool;
  last: ResizeObserverEntry | null;
}

// A pop-out can outlive its main window's animation frames. Observe the
// element in its own document and release the observer with its last target.
const pools = new WeakMap<typeof globalThis, Pool>();
const targets = new WeakMap<Element, Target>();

function notify(subscription: Subscription, entries: readonly ResizeObserverEntry[]) {
  if (!subscription.active) return;
  try {
    subscription.callback(entries);
  } catch (error) {
    queueMicrotask(() => {
      throw error;
    });
  }
}

function deliver(entries: readonly ResizeObserverEntry[]) {
  const batches = new Map<Subscription, ResizeObserverEntry[]>();
  for (const entry of entries) {
    const target = targets.get(entry.target);
    if (!target) continue;
    target.last = entry;
    for (const subscription of target.subscriptions) {
      const batch = batches.get(subscription);
      if (batch) batch.push(entry);
      else batches.set(subscription, [entry]);
    }
  }
  if (batches.size !== 0) {
    flushSync(() => {
      for (const [subscription, batch] of batches) notify(subscription, batch);
    });
  }
}

function attach(element: Element, owner: typeof globalThis): Pool {
  let pool = pools.get(owner);
  if (pool === undefined) {
    const Observer = owner.ResizeObserver ?? ResizeObserver;
    pool = { owner, observer: new Observer(deliver), count: 0 };
    pools.set(owner, pool);
  }
  pool.count++;
  pool.observer.observe(element);
  return pool;
}

function detach(element: Element, pool: Pool) {
  if (--pool.count === 0) {
    pool.observer.disconnect();
    pools.delete(pool.owner);
  } else {
    pool.observer.unobserve(element);
  }
}

/** For measurements that resize an ancestor of the observed nodes. Read the
 * latest layout once per frame, outside the current observer delivery cycle. */
export function observeResizeOnFrame(
  elements: Element | readonly Element[],
  measure: () => void,
): () => void {
  let pending: { owner: Window; id: number } | undefined;
  const stop = observeResize(elements, ([entry]) => {
    if (pending || !entry) return;
    const owner = entry.target.ownerDocument.defaultView ?? window;
    const id = owner.requestAnimationFrame(() => {
      pending = undefined;
      measure();
    });
    pending = { owner, id };
  });
  return () => {
    stop();
    if (pending) pending.owner.cancelAnimationFrame(pending.id);
    pending = undefined;
  };
}

/** Flushes callbacks together before paint; ordinary React updates would leave a stale frame. */
export function observeResize(
  elements: Element | readonly Element[],
  callback: ResizeCallback,
): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  const subscription: Subscription = { callback, active: true };
  const observed: readonly Element[] = Array.isArray(elements) ? elements : [elements as Element];
  const initial: ResizeObserverEntry[] = [];
  for (const element of observed) {
    const owner = element.ownerDocument?.defaultView ?? globalThis;
    const target = targets.get(element);
    if (!target) {
      targets.set(element, {
        subscriptions: new Set([subscription]),
        pool: attach(element, owner),
        last: null,
      });
      continue;
    }
    if (target.subscriptions.has(subscription)) continue;
    target.subscriptions.add(subscription);
    if (target.pool.owner !== owner) {
      detach(element, target.pool);
      target.pool = attach(element, owner);
      target.last = null;
    } else if (target.last) initial.push(target.last);
  }
  // Re-observing within a resize callback creates another notification cycle.
  // Replay the cached batch after mount, unless a live update superseded it.
  if (initial.length > 0) {
    queueMicrotask(() => {
      if (!subscription.active) return;
      const current = initial.filter((entry) => targets.get(entry.target)?.last === entry);
      if (current.length > 0) flushSync(() => notify(subscription, current));
    });
  }
  return () => {
    if (!subscription.active) return;
    subscription.active = false;
    for (const element of observed) {
      const target = targets.get(element);
      if (!target?.subscriptions.delete(subscription) || target.subscriptions.size > 0) continue;
      targets.delete(element);
      detach(element, target.pool);
    }
  };
}
