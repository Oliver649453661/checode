import type { ComponentType } from "react";

function memoizeLoader<TComponent extends ComponentType<any>>(
  load: () => TComponent,
): () => ComponentType<Record<string, unknown>> {
  let loaded: ComponentType<Record<string, unknown>> | null = null;
  return () => {
    if (loaded === null) {
      loaded = load() as unknown as ComponentType<Record<string, unknown>>;
    }
    return loaded;
  };
}

/**
 * Defers synchronous Metro module evaluation of non-initial route screens until first render.
 * Preserves exact screen prop types for React Navigation static configs with zero Suspense flicker.
 */
export function lazyScreen<TComponent extends ComponentType<any>>(
  load: () => TComponent,
  displayName?: string,
): TComponent {
  const resolve = memoizeLoader(load);
  function LazyRouteScreen(props: Record<string, unknown>) {
    const Component = resolve();
    return <Component {...props} />;
  }
  LazyRouteScreen.displayName = displayName ?? "LazyRouteScreen";
  return LazyRouteScreen as unknown as TComponent;
}
