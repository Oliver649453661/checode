import { memo, type Ref, useEffect, useImperativeHandle, useRef } from "react";

export interface SendInkBurstHandle {
  burst: () => void;
}

const INK_DROPLET_COLORS = ["#00C7FC", "#FF2D55", "#FF9F0A", "#6E56CF", "#30D158"] as const;
const DROPLET_COUNT = 20;
const BURST_DURATION_MS = 960;
const LOGICAL_SIZE = 128;
const ORIGIN_X = LOGICAL_SIZE / 2;
const ORIGIN_Y = LOGICAL_SIZE / 2;

interface InkParticle {
  cos: number;
  sin: number;
  startRadius: number;
  travelDistance: number;
  gravity: number;
  r: number;
  delay: number;
  color: string;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function getSafe2dContext(canvas: HTMLCanvasElement | null): CanvasRenderingContext2D | null {
  if (!canvas || typeof canvas.getContext !== "function") {
    return null;
  }
  try {
    return canvas.getContext("2d");
  } catch {
    return null;
  }
}

function alignCanvasToPrimaryAction(canvas: HTMLCanvasElement): boolean {
  const host = canvas.parentElement;
  const target = host?.querySelector<HTMLElement>('[data-composer-primary-action="true"]');
  if (!host || !target) return false;
  const hostRect = host.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  if (hostRect.width <= 0 || targetRect.width <= 0) return false;
  canvas.style.left = `${targetRect.left - hostRect.left + targetRect.width / 2}px`;
  canvas.style.top = `${targetRect.top - hostRect.top + targetRect.height / 2}px`;
  return true;
}

function startCanvasInkBurst(
  canvas: HTMLCanvasElement | null,
  animIdRef: { current: number | null },
): void {
  const view = canvas?.ownerDocument.defaultView;
  if (!view || view.document.hidden || prefersReducedMotion()) {
    return;
  }
  const ctx = getSafe2dContext(canvas);
  if (!canvas || !ctx) {
    return;
  }

  if (!alignCanvasToPrimaryAction(canvas)) {
    return;
  }

  if (animIdRef.current !== null) {
    view.cancelAnimationFrame(animIdRef.current);
    animIdRef.current = null;
  }

  const dpr = Math.min(view.devicePixelRatio || 1, 3);
  const targetPx = Math.round(LOGICAL_SIZE * dpr);
  if (canvas.width !== targetPx || canvas.height !== targetPx) {
    canvas.width = targetPx;
    canvas.height = targetPx;
  }

  const particles: InkParticle[] = Array.from({ length: DROPLET_COUNT }, (_, index) => {
    const angle = (Math.PI * 2 * index) / DROPLET_COUNT + (Math.random() - 0.5) * 0.34;
    return {
      cos: Math.cos(angle),
      sin: Math.sin(angle),
      startRadius: 15 + Math.random() * 3,
      travelDistance: 16 + Math.random() * 20,
      gravity: 7 + Math.random() * 5,
      r: 2.0 + Math.random() * 2.2,
      delay: (index % 3) * 0.04,
      color: INK_DROPLET_COLORS[index % INK_DROPLET_COLORS.length]!,
    };
  });

  const start = view.performance.now();
  const tick = (now: number) => {
    const t = Math.max(0, (now - start) / BURST_DURATION_MS);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, LOGICAL_SIZE, LOGICAL_SIZE);
    if (t >= 1 || view.document.hidden) {
      ctx.globalAlpha = 1;
      animIdRef.current = null;
      return;
    }
    for (const particle of particles) {
      if (t <= particle.delay) continue;
      const p = Math.min(1, (t - particle.delay) / (1 - particle.delay));
      const ease = 1 - (1 - p) ** 3;
      const dist = particle.startRadius + particle.travelDistance * ease;
      const x = ORIGIN_X + particle.cos * dist;
      const y = ORIGIN_Y + particle.sin * dist - 3.5 * ease + particle.gravity * p * p;
      const alpha =
        p < 0.28 ? Math.min(1, p / 0.08) : Math.max(0, ((1 - (p - 0.28) / 0.72) as number) ** 1.5);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = particle.color;
      ctx.beginPath();
      ctx.arc(x, y, Math.max(0.35, particle.r * (1 - p * 0.42)), 0, Math.PI * 2);
      ctx.fill();
    }
    animIdRef.current = view.requestAnimationFrame(tick);
  };

  animIdRef.current = view.requestAnimationFrame(tick);
}

/**
 * Centered 960ms time-parametric HiDPI ink burst anchored around the primary send button (`0%` idle CPU).
 */
export const SendInkBurst = memo(function SendInkBurst({ ref }: { ref?: Ref<SendInkBurstHandle> }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const animIdRef = useRef<number | null>(null);

  useImperativeHandle(ref, () => ({
    burst: () => startCanvasInkBurst(canvasRef.current, animIdRef),
  }));

  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- cancel animation frames when the canvas leaves the visible document
  useEffect(() => {
    const canvas = canvasRef.current;
    const view = canvas?.ownerDocument.defaultView;
    if (!canvas || !view) return;
    const cancel = () => {
      if (animIdRef.current === null) return;
      view.cancelAnimationFrame(animIdRef.current);
      animIdRef.current = null;
      getSafe2dContext(canvas)?.clearRect(0, 0, LOGICAL_SIZE, LOGICAL_SIZE);
    };
    const onVisibilityChange = () => {
      if (view.document.hidden) cancel();
    };
    view.document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      view.document.removeEventListener("visibilitychange", onVisibilityChange);
      cancel();
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      width={LOGICAL_SIZE}
      height={LOGICAL_SIZE}
      aria-hidden="true"
      data-send-ink-burst="true"
      className="pointer-events-none absolute top-1/2 left-1/2 z-30 size-32 -translate-x-1/2 -translate-y-1/2"
    />
  );
});
