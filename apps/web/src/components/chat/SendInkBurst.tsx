import { memo, type Ref, useEffect, useImperativeHandle, useRef } from "react";

export interface SendInkBurstHandle {
  burst: () => void;
}

const INK_DROPLET_COLORS = ["#00C7FC", "#FF2D55", "#FF9F0A", "#6E56CF", "#30D158"] as const;
const DROPLET_COUNT = 18;
const BURST_DURATION_MS = 520;
const LOGICAL_SIZE = 120;
const ORIGIN_X = LOGICAL_SIZE / 2;
const ORIGIN_Y = LOGICAL_SIZE / 2;

interface InkParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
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

function startCanvasInkBurst(
  canvas: HTMLCanvasElement | null,
  animIdRef: { current: number | null },
): void {
  if (typeof window === "undefined" || prefersReducedMotion()) {
    return;
  }
  const ctx = getSafe2dContext(canvas);
  if (!canvas || !ctx) {
    return;
  }

  if (animIdRef.current !== null) {
    window.cancelAnimationFrame(animIdRef.current);
    animIdRef.current = null;
  }

  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const targetPx = Math.round(LOGICAL_SIZE * dpr);
  if (canvas.width !== targetPx || canvas.height !== targetPx) {
    canvas.width = targetPx;
    canvas.height = targetPx;
  }

  const particles: InkParticle[] = Array.from({ length: DROPLET_COUNT }, (_, index) => {
    const angle = (Math.PI * 2 * index) / DROPLET_COUNT + (Math.random() - 0.5) * 0.35;
    const speed = 2.0 + Math.random() * 3.1;
    return {
      x: ORIGIN_X,
      y: ORIGIN_Y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 0.6,
      r: 1.8 + Math.random() * 2.2,
      color: INK_DROPLET_COLORS[index % INK_DROPLET_COLORS.length]!,
    };
  });

  const start = performance.now();
  const tick = (now: number) => {
    const t = (now - start) / BURST_DURATION_MS;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, LOGICAL_SIZE, LOGICAL_SIZE);
    if (t >= 1) {
      ctx.globalAlpha = 1;
      animIdRef.current = null;
      return;
    }
    for (const particle of particles) {
      particle.x += particle.vx;
      particle.y += particle.vy;
      particle.vy += 0.1;
      particle.vx *= 0.96;
      ctx.globalAlpha = Math.max(0, 1 - t * t);
      ctx.fillStyle = particle.color;
      ctx.beginPath();
      ctx.arc(particle.x, particle.y, Math.max(0.2, particle.r * (1 - t * 0.35)), 0, Math.PI * 2);
      ctx.fill();
    }
    animIdRef.current = window.requestAnimationFrame(tick);
  };

  animIdRef.current = window.requestAnimationFrame(tick);
}

/**
 * Centered 520ms HiDPI ink micro-burst anchored directly around the primary send button (`0%` idle CPU).
 */
export const SendInkBurst = memo(function SendInkBurst({ ref }: { ref?: Ref<SendInkBurstHandle> }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const animIdRef = useRef<number | null>(null);

  useImperativeHandle(ref, () => ({
    burst: () => startCanvasInkBurst(canvasRef.current, animIdRef),
  }));

  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- cancels active rAF if unmounted mid-burst
  useEffect(() => {
    return () => {
      if (animIdRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(animIdRef.current);
        animIdRef.current = null;
      }
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      width={LOGICAL_SIZE}
      height={LOGICAL_SIZE}
      aria-hidden="true"
      data-send-ink-burst="true"
      className="pointer-events-none absolute top-1/2 left-1/2 z-30 size-30 -translate-x-1/2 -translate-y-1/2"
    />
  );
});
