import {
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "@cheche/client-runtime/model-traits";
import type { EffortDisplay } from "@cheche/contracts/settings";
import {
  memo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { useRenderedAppearance } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { resolveEffortGlyph } from "./EffortGlyph";
import {
  type TraitsSectionVisibility,
  type TraitsSelectionInput,
  useTraitsSelection,
} from "./TraitsPicker";

// The inline control uses the four colors of CheCode's Soft Pastel Aurora palette.
const AURORA_PALETTES = {
  light: {
    track: "#F5F3FF",
    edge: "#E7E2FC",
    thumb: "#FFFFFF",
    stops: [
      "color-mix(in srgb, #BAE6FD 60%, #4338CA)",
      "color-mix(in srgb, #DDD6FE 62%, #6D28D9)",
      "color-mix(in srgb, #FBCFE8 63%, #9D174D)",
      "color-mix(in srgb, #FDE68A 77%, #BE185D)",
    ],
  },
  dark: {
    track: "#191724",
    edge: "#2D2942",
    thumb: "#FFFFFF",
    stops: ["#A5B4FC", "#D8B4FE", "#F472B6", "#FDE68A"],
  },
} as const;

const MAX_INLINE_CAPSULE_CHOICES = 6;
const THUMB_INSET_PX = 13;

export function effortStepColor(
  stops: readonly [string, string, string, string],
  ratio: number,
): string {
  const position = Math.max(0, Math.min(ratio, 1)) * (stops.length - 1);
  const left = Math.floor(position);
  const first = stops[left]!;
  const second = stops[Math.ceil(position)]!;
  if (first === second) return first;
  return `color-mix(in srgb, ${first}, ${second} ${(position - left) * 100}%)`;
}

export function computeCapsuleDragRatio(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
): number {
  const travel = Math.max(1, rectWidth - 2 * THUMB_INSET_PX);
  return Math.max(0, Math.min(1, (clientX - rectLeft - THUMB_INSET_PX) / travel));
}

export function snapCapsuleRatioToIndex(ratio: number, choiceCount: number): number {
  if (choiceCount <= 1) return 0;
  const clamped = Math.max(0, Math.min(1, ratio));
  return Math.max(0, Math.min(choiceCount - 1, Math.round(clamped * (choiceCount - 1))));
}

export function resolveEffortCapsuleState(visibility: TraitsSectionVisibility | null) {
  if (!visibility || visibility.modelIsUnavailable) return null;
  const descriptor = visibility.selectDescriptors.find(
    (candidate) => candidate.id !== "serviceTier" && isReasoningSelect(candidate),
  );
  if (!descriptor) return null;
  const choices = selectableProviderOptionChoices(descriptor);
  if (choices.length < 2 || choices.length > MAX_INLINE_CAPSULE_CHOICES) return null;
  return { descriptor, choices, visibility };
}

export const ComposerEffortCapsule = memo(function ComposerEffortCapsule(props: {
  traits: TraitsSelectionInput;
  state: NonNullable<ReturnType<typeof resolveEffortCapsuleState>>;
  display: EffortDisplay;
  disabled?: boolean;
}) {
  const { descriptor, choices } = props.state;
  const traits = useTraitsSelection(props.traits);
  const appearance = useRenderedAppearance();
  const [dragState, setDragState] = useState<{ pointerId: number; ratio: number } | null>(null);

  const isPrimary = descriptor.id === traits.primarySelectDescriptor?.id;
  const rawValue = traits.selectValue(descriptor);
  const isUltrathink = isPrimary && traits.ultrathinkPromptControlled && rawValue === "ultrathink";
  const isLocked = Boolean(props.disabled) || (isPrimary && traits.ultrathinkInBodyText);

  const matchedIndex = choices.findIndex((choice) => choice.id === rawValue);
  const defaultIndex = Math.max(
    0,
    choices.findIndex((choice) => choice.isDefault),
  );
  const selectedIndex =
    matchedIndex >= 0 ? matchedIndex : isUltrathink ? choices.length - 1 : defaultIndex;

  const dragging = dragState !== null && !isLocked;
  const ratio = dragging ? dragState.ratio : selectedIndex / Math.max(1, choices.length - 1);
  const visualIndex = dragging
    ? snapCapsuleRatioToIndex(dragState.ratio, choices.length)
    : selectedIndex;
  const visualChoice = choices[visualIndex] ?? choices[0]!;

  const palette = AURORA_PALETTES[appearance];
  const thumbColor = effortStepColor(palette.stops, ratio);
  const valueText =
    !dragging && isUltrathink
      ? (descriptor.options.find((option) => option.id === "ultrathink")?.label ?? rawValue)
      : visualChoice.label;

  const commitIndex = (nextIndex: number) => {
    const nextChoice = choices[nextIndex];
    if (!nextChoice || isLocked) return;
    if (nextChoice.id !== rawValue) {
      traits.changeSelect(descriptor, nextChoice.id);
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isLocked || dragState !== null) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.focus({ preventScroll: true });
    try {
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {}
    } catch {
      // Synthetic pointer events in unit/headless environments may not register an active pointer id.
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const nextRatio = computeCapsuleDragRatio(event.clientX, rect.left, rect.width);
    setDragState({ pointerId: event.pointerId, ratio: nextRatio });
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragState || dragState.pointerId !== event.pointerId || isLocked) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const nextRatio = computeCapsuleDragRatio(event.clientX, rect.left, rect.width);
    setDragState({ pointerId: event.pointerId, ratio: nextRatio });
  };

  const finishPointerDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragState || dragState.pointerId !== event.pointerId) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const finalRatio =
      rect.width > 0
        ? computeCapsuleDragRatio(event.clientX, rect.left, rect.width)
        : dragState.ratio;
    const snapped = snapCapsuleRatioToIndex(finalRatio, choices.length);
    setDragState(null);
    commitIndex(snapped);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isLocked) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      nextIndex = Math.max(0, selectedIndex - 1);
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      nextIndex = Math.min(choices.length - 1, selectedIndex + 1);
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = choices.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    event.stopPropagation();
    commitIndex(nextIndex);
  };
  const cancelDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragState?.pointerId === event.pointerId) setDragState(null);
  };

  return (
    <div
      role="slider"
      data-resting-controls-separator="true"
      data-composer-effort-capsule="true"
      data-composer-shortcut="composer.effort"
      tabIndex={isLocked ? -1 : 0}
      aria-label={descriptor.label}
      aria-valuemin={0}
      aria-valuemax={choices.length - 1}
      aria-valuenow={visualIndex}
      aria-valuetext={valueText}
      aria-disabled={isLocked || undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishPointerDrag}
      onPointerCancel={cancelDrag}
      onLostPointerCapture={cancelDrag}
      onKeyDown={handleKeyDown}
      className={cn(
        "relative ms-1 inline-flex h-7 shrink-0 touch-none items-center rounded-full select-none outline-none [--effort-pitch:22px] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset pointer-coarse:h-9 pointer-coarse:[--effort-pitch:28px]",
        isLocked ? "cursor-not-allowed opacity-60" : "cursor-grab active:cursor-grabbing",
      )}
      style={{ width: `calc(${Math.max(4, choices.length)} * var(--effort-pitch) + 20px)` }}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 h-[26px] rounded-full border forced-colors:border-current!"
        style={{ backgroundColor: palette.track, borderColor: palette.edge }}
      />
      {props.display === "bars" ? null : (
        <span
          aria-hidden="true"
          data-effort-gradient=""
          className="pointer-events-none absolute inset-x-[2.5px] top-1/2 h-[21px] -translate-y-1/2 rounded-full forced-colors:inset-x-[13px] forced-colors:h-[5px] forced-colors:forced-color-adjust-none forced-colors:bg-current! forced-colors:bg-none!"
          style={{
            backgroundImage: `linear-gradient(90deg in srgb, ${palette.stops.join(", ")})`,
          }}
        />
      )}
      <span
        aria-hidden="true"
        className="pointer-events-none relative h-4 flex-1"
        style={{ marginInline: THUMB_INSET_PX }}
      >
        {props.display === "bars"
          ? choices.map((choice, index) => {
              const position = index / (choices.length - 1);
              const glyph = resolveEffortGlyph(descriptor, choice.id);
              const bar = glyph && !glyph.special ? glyph : null;
              return (
                <span
                  key={choice.id}
                  data-effort-step={choice.id}
                  data-effort-mark={bar ? "bar" : "swatch"}
                  className={cn(
                    "absolute -translate-x-1/2 rounded-full motion-safe:transition-opacity forced-colors:forced-color-adjust-none forced-colors:bg-current!",
                    bar ? "bottom-0 w-1.5" : "top-1/2 size-1.5 -translate-y-1/2",
                  )}
                  style={{
                    left: `${position * 100}%`,
                    backgroundColor: effortStepColor(palette.stops, position),
                    opacity: index <= visualIndex ? 1 : 0.65,
                    ...(bar ? { height: 5 + Math.round((bar.filled / bar.count) * 11) } : {}),
                  }}
                />
              );
            })
          : null}
        <span
          data-effort-thumb=""
          className={cn(
            "absolute top-1/2 grid size-[19px] -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border shadow-xs forced-colors:border-current! forced-colors:bg-background! forced-colors:shadow-none",
            !dragging &&
              "motion-safe:transition-[left] motion-safe:duration-150 motion-safe:ease-out",
          )}
          style={{
            left: `${ratio * 100}%`,
            backgroundColor: palette.thumb,
            borderColor: `color-mix(in srgb, ${thumbColor} 72%, ${palette.edge})`,
          }}
        >
          <span
            className="size-[11px] rounded-full forced-colors:forced-color-adjust-none forced-colors:bg-current!"
            style={{ backgroundColor: thumbColor }}
          />
        </span>
      </span>
    </div>
  );
});
