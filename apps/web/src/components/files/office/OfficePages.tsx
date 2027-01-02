import { useGT } from "gt-react";
import { observeResize } from "~/lib/observeResize";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

export type PageSize = {
  readonly width: number;
  readonly height: number;
  readonly background?: string | undefined;
};
export type PaintPage = (
  index: number,
  canvas: HTMLCanvasElement,
  scale: number,
  signal: AbortSignal,
) => Promise<void>;

const PAGE_PADDING_Y = 24;
const PAGE_GAP = 16;
const PAGE_HORIZONTAL_INSET = 48;
const INITIAL_VISIBLE_PAGES = 6;
const EMPTY_FOOTER_EXTRAS: ReadonlyMap<number, number> = new Map();

interface OfficePageLayout {
  readonly tops: readonly number[];
  readonly bottoms: readonly number[];
}

function pageScale(pageWidth: number, containerWidth: number): number {
  return Math.min(1, Math.max(0, containerWidth - PAGE_HORIZONTAL_INSET) / pageWidth);
}

function computeOfficePageLayout(
  pages: readonly PageSize[],
  width: number,
  footerExtras: ReadonlyMap<number, number>,
): OfficePageLayout {
  const count = pages.length;
  const tops = new Array<number>(count);
  const bottoms = new Array<number>(count);
  let y = PAGE_PADDING_Y;
  for (let index = 0; index < count; index++) {
    const page = pages[index]!;
    const height = page.height * pageScale(page.width, width) + (footerExtras.get(index) ?? 0);
    tops[index] = y;
    y += height;
    bottoms[index] = y;
    y += PAGE_GAP;
  }
  return { tops, bottoms };
}

/** First page whose bottom extends past `threshold`, in O(log N). */
function findCurrentPageIndex(bottoms: readonly number[], threshold: number): number {
  const count = bottoms.length;
  if (count === 0) return 0;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bottoms[mid]! > threshold) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Inclusive `[start, end]` range of pages within one viewport above and below the scroll view. */
function visibleOfficePageRange(
  layout: OfficePageLayout,
  scrollTop: number,
  viewportHeight: number,
): { readonly start: number; readonly end: number } {
  const count = layout.tops.length;
  if (count === 0) return { start: 0, end: -1 };
  const minY = scrollTop - viewportHeight;
  const maxY = scrollTop + viewportHeight * 2;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (layout.bottoms[mid]! >= minY) hi = mid;
    else lo = mid + 1;
  }
  const start = lo;
  lo = start;
  hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (layout.tops[mid]! <= maxY) lo = mid;
    else hi = mid - 1;
  }
  return { start, end: lo };
}

export function OfficePages(props: {
  pages: readonly PageSize[];
  paint: PaintPage;
  kind: "slide" | "page";
  overlay?: (index: number) => ReactNode;
  footer?: (index: number) => ReactNode;
  scrollRef?: RefObject<((index: number, y?: number) => void) | null>;
  onPageChange?: (index: number) => void;
  onError: (error: unknown) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 800 });
  const [settledWidth, setSettledWidth] = useState(0);
  const [dpr, setDpr] = useState(() =>
    typeof window === "undefined" ? 1 : window.devicePixelRatio || 1,
  );
  const [visibleRange, setVisibleRange] = useState<{
    readonly start: number;
    readonly end: number;
  }>({ start: 0, end: INITIAL_VISIBLE_PAGES - 1 });
  const [footerState, setFooterState] = useState<{
    readonly pages: readonly PageSize[];
    readonly width: number;
    readonly extras: ReadonlyMap<number, number>;
  }>({ pages: props.pages, width: 0, extras: EMPTY_FOOTER_EXTRAS });

  const width = viewport.width;
  const footerExtras =
    footerState.pages === props.pages && footerState.width === width
      ? footerState.extras
      : EMPTY_FOOTER_EXTRAS;
  const layout = computeOfficePageLayout(props.pages, width, footerExtras);

  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- Subscribe once to display density changes so canvas rasters match the current screen.
  useEffect(() => {
    const query = matchMedia(`(resolution: ${dpr}dppx)`);
    const change = () => setDpr(window.devicePixelRatio || 1);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, [dpr]);

  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- Measure the scroll container before paint and observe its size, debouncing raster resizing and releasing the observer and timer on unmount.
  useLayoutEffect(() => {
    const root = scroller.current;
    if (!root) return;
    // Early page jumps need measured container dimensions before the first resize callback runs.
    setViewport({ width: root.clientWidth, height: root.clientHeight || 800 });
    let timer: ReturnType<typeof setTimeout>;
    const unobserve = observeResize(root, ([entry]) => {
      if (!entry) return;
      const nextWidth = entry.contentRect.width;
      const nextHeight = entry.contentRect.height || root.clientHeight || 800;
      setViewport((current) =>
        current.width === nextWidth && current.height === nextHeight
          ? current
          : { width: nextWidth, height: nextHeight },
      );
      clearTimeout(timer);
      timer = setTimeout(() => setSettledWidth(nextWidth), 150);
    });
    return () => {
      clearTimeout(timer);
      unobserve();
    };
  }, []);

  // A page laid out after the request takes the scroll once layout reaches it, unless the reader moves first.
  const pendingScroll = useRef<{ index: number; y: number; top: number }>(undefined);
  // The caller already chose the page for a jump; its scroll event must not re-derive one, since a jump clamped at the bottom would read as the last page.
  const programmaticScrollTop = useRef<number>(undefined);

  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- Drop a scroll request for a page the new page list does not have, so a later document never takes it.
  useEffect(() => {
    if ((pendingScroll.current?.index ?? 0) >= props.pages.length)
      pendingScroll.current = undefined;
  }, [props.pages]);

  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- Keep the rendered page window and any deferred jump aligned with layout changes.
  useLayoutEffect(() => {
    const root = scroller.current;
    if (!root) return;
    const pending = pendingScroll.current;
    if (pending && width > 0 && pending.index < props.pages.length) {
      pendingScroll.current = undefined;
      if (Math.abs(root.scrollTop - pending.top) <= 1) {
        const page = props.pages[pending.index]!;
        const top = Math.max(
          0,
          layout.tops[pending.index]! + pending.y * pageScale(page.width, width) - PAGE_PADDING_Y,
        );
        const before = root.scrollTop;
        root.scrollTo({ top });
        if (root.scrollTop !== before) programmaticScrollTop.current = root.scrollTop;
      }
    }
    const next =
      width > 0
        ? visibleOfficePageRange(layout, root.scrollTop, viewport.height)
        : { start: 0, end: Math.min(props.pages.length - 1, INITIAL_VISIBLE_PAGES - 1) };
    setVisibleRange((current) =>
      current.start === next.start && current.end === next.end ? current : next,
    );
  }, [layout, props.pages, viewport.height, width]);

  const cancelPendingScroll = () => {
    pendingScroll.current = undefined;
  };

  useImperativeHandle(
    props.scrollRef,
    () =>
      (index: number, y = 0) => {
        const root = scroller.current;
        const page = props.pages[index];
        if (!root || !page || width <= 0) {
          pendingScroll.current = { index, y, top: root?.scrollTop ?? 0 };
          return;
        }
        pendingScroll.current = undefined;
        const top = Math.max(
          0,
          layout.tops[index]! + y * pageScale(page.width, width) - PAGE_PADDING_Y,
        );
        const next = visibleOfficePageRange(layout, top, viewport.height);
        setVisibleRange((current) =>
          current.start === next.start && current.end === next.end ? current : next,
        );
        const before = root.scrollTop;
        root.scrollTo({ top });
        if (root.scrollTop !== before) programmaticScrollTop.current = root.scrollTop;
      },
    [layout, props.pages, viewport.height, width],
  );

  const reportFooterHeight = useStableCallback((index: number, extra: number) => {
    setFooterState((current) => {
      const base =
        current.pages === props.pages && current.width === width
          ? current.extras
          : EMPTY_FOOTER_EXTRAS;
      const previous = base.get(index) ?? 0;
      if (Math.abs(previous - extra) < 0.5) return current;
      const next = new Map(base);
      if (extra < 0.5) next.delete(index);
      else next.set(index, extra);
      return { pages: props.pages, width, extras: next };
    });
  });

  const count = props.pages.length;
  const start = count === 0 ? 0 : Math.min(visibleRange.start, count - 1);
  const end = count === 0 ? -1 : Math.min(visibleRange.end, count - 1);
  const topSpacerHeight =
    start > 0 ? Math.max(0, layout.tops[start]! - PAGE_PADDING_Y - PAGE_GAP) : 0;
  const bottomSpacerHeight =
    end >= 0 && end < count - 1
      ? Math.max(0, layout.bottoms[count - 1]! - layout.bottoms[end]! - PAGE_GAP)
      : 0;
  const rasterWidth = settledWidth || width;
  const onFooterHeight = props.footer ? reportFooterHeight : undefined;

  return (
    <div
      ref={scroller}
      className="relative min-h-0 flex-1 overflow-auto bg-muted/60"
      data-office-pages
      onWheel={cancelPendingScroll}
      onPointerDown={cancelPendingScroll}
      onKeyDown={cancelPendingScroll}
      onScroll={() => {
        const root = scroller.current;
        if (!root) return;
        if (width > 0 && count > 0) {
          const next = visibleOfficePageRange(layout, root.scrollTop, viewport.height);
          setVisibleRange((current) =>
            current.start === next.start && current.end === next.end ? current : next,
          );
        }
        const programmaticTop = programmaticScrollTop.current;
        if (programmaticTop !== undefined) {
          programmaticScrollTop.current = undefined;
          if (Math.abs(root.scrollTop - programmaticTop) <= 1) return;
        }
        if (!props.onPageChange || count === 0) return;
        if (
          root.scrollHeight > root.clientHeight &&
          root.scrollTop + root.clientHeight >= root.scrollHeight - 1
        ) {
          props.onPageChange(count - 1);
          return;
        }
        props.onPageChange(findCurrentPageIndex(layout.bottoms, root.scrollTop + PAGE_PADDING_Y));
      }}
    >
      <div className="flex flex-col items-center gap-4 py-6">
        {start > 0 ? (
          <div className="shrink-0" style={{ height: topSpacerHeight }} aria-hidden="true" />
        ) : null}
        {end >= start
          ? props.pages.slice(start, end + 1).map((page, offset) => {
              const index = start + offset;
              return (
                <OfficePage
                  key={index}
                  page={page}
                  index={index}
                  dpr={dpr}
                  scale={pageScale(page.width, width)}
                  rasterScale={pageScale(page.width, rasterWidth)}
                  paint={props.paint}
                  kind={props.kind}
                  overlay={props.overlay}
                  footer={props.footer}
                  onFooterHeight={onFooterHeight}
                  onError={props.onError}
                />
              );
            })
          : null}
        {end >= 0 && end < count - 1 ? (
          <div className="shrink-0" style={{ height: bottomSpacerHeight }} aria-hidden="true" />
        ) : null}
      </div>
    </div>
  );
}

function OfficePage(props: {
  page: PageSize;
  index: number;
  dpr: number;
  scale: number;
  rasterScale: number;
  paint: PaintPage;
  kind: "slide" | "page";
  overlay?: ((index: number) => ReactNode) | undefined;
  footer?: ((index: number) => ReactNode) | undefined;
  onFooterHeight?: ((index: number, extra: number) => void) | undefined;
  onError: (error: unknown) => void;
}) {
  const {
    dpr,
    rasterScale,
    index,
    onError,
    page,
    paint,
    scale,
    kind,
    overlay,
    footer,
    onFooterHeight,
  } = props;
  const gt = useGT();
  const outer = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- Measure variable slide footer heights so virtualized spacers stay accurate.
  useLayoutEffect(() => {
    const node = outer.current;
    if (!node || !onFooterHeight || scale <= 0) return;
    const report = () => {
      onFooterHeight(index, Math.max(0, node.offsetHeight - page.height * scale));
    };
    report();
    return observeResize(node, report);
  }, [index, onFooterHeight, page.height, scale]);

  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- Paint the visible page canvas at the current raster scale and cancel obsolete paint requests.
  useEffect(() => {
    const target = canvas.current;
    if (!target || dpr <= 0 || rasterScale <= 0) return;
    const controller = new AbortController();
    void paint(index, target, rasterScale, controller.signal).catch((cause: unknown) => {
      if (!controller.signal.aborted) onError(cause);
    });
    return () => controller.abort();
  }, [index, paint, rasterScale, onError, dpr]);

  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- Release the canvas backing store when its page unmounts from the viewport window.
  useEffect(() => {
    const target = canvas.current;
    return () => {
      if (target) {
        target.width = 0;
        target.height = 0;
      }
    };
  }, []);

  return (
    <div ref={outer} className="flex shrink-0 flex-col gap-3" style={{ width: page.width * scale }}>
      <div
        role="group"
        aria-label={
          kind === "slide"
            ? gt`Slide ${{ number: String(index + 1) }}`
            : gt`Page ${{ number: String(index + 1) }}`
        }
        className="relative shrink-0 shadow-md"
        style={{
          width: page.width * scale,
          height: page.height * scale,
          background: page.background ?? "#fff",
        }}
      >
        <canvas ref={canvas} aria-hidden="true" className="absolute inset-0 block size-full" />
        {overlay?.(index)}
      </div>
      {footer?.(index)}
    </div>
  );
}
