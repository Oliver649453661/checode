import { Suspense, lazy, type ComponentType } from "react";

/**
 * Defers module evaluation of non-initial screens via dynamic `import()` so Rolldown wraps them
 * in lazy initializers. Caches the resolved component so subsequent renders skip Suspense.
 */
export function lazyScreen<TComponent extends ComponentType<any>>(
  load: () => Promise<TComponent>,
  displayName?: string,
): TComponent {
  let resolved: ComponentType<Record<string, unknown>> | null = null;
  const LazyComponent = lazy(async () => {
    const component = (await load()) as unknown as ComponentType<Record<string, unknown>>;
    resolved = component;
    return { default: component };
  });

  function LazyRouteScreen(props: Record<string, unknown>) {
    if (resolved !== null) {
      const Component = resolved;
      return <Component {...props} />;
    }
    return (
      <Suspense fallback={null}>
        <LazyComponent {...props} />
      </Suspense>
    );
  }

  LazyRouteScreen.displayName = displayName ?? "LazyRouteScreen";
  return LazyRouteScreen as unknown as TComponent;
}
