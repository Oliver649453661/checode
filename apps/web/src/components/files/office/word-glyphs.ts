import type {
  DisplayPage,
  DisplayPrimitive,
  GlyphRunPrimitive,
} from "@betteroffice/docx/layout/render";

/**
 * The page as the canvas paints it. The engine sets each glyph no bundled face has, such as Thai or Devanagari ones and
 * emoji, as a run of its own, which the canvas draws with the system's fonts. Neighbouring runs join here, so the
 * canvas shapes their text whole and marks join their letters. A run wider than the room the engine left it shrinks
 * into that room, rather than over the text after it.
 */
export function withWholeMissingGlyphs(
  page: DisplayPage,
  measure: OffscreenCanvasRenderingContext2D,
): DisplayPage {
  const regions = [
    page.primitives,
    page.header?.primitives,
    page.footer?.primitives,
    ...(page.noteAreas ?? []).map((area) => area.primitives),
  ];

  if (!regions.some((primitives) => primitives?.some(missing))) return page;

  const encoder = new TextEncoder();
  const join = (primitives: readonly DisplayPrimitive[]) => {
    const joined: DisplayPrimitive[] = [];
    let previous: GlyphRunPrimitive | undefined;
    let active: GlyphRunPrimitive | undefined;
    let bytes = 0;

    for (const primitive of primitives) {
      if (missing(primitive)) {
        if (previous && continues(previous, primitive)) {
          if (!active) {
            active = { ...previous, glyphs: [...previous.glyphs] };
            joined[joined.length - 1] = active;
            bytes = encoder.encode(previous.text).length;
          }

          // A split surrogate pair encodes as four bytes together, six as two replacement characters.
          const splitPair =
            /^[\uDC00-\uDFFF]/u.test(primitive.text) && /[\uD800-\uDBFF]$/u.test(active.text);
          for (const glyph of primitive.glyphs) {
            const cluster = splitPair
              ? glyph.cluster === 0
                ? bytes - 3
                : glyph.cluster + bytes - 2
              : glyph.cluster + bytes;
            active.glyphs.push({ ...glyph, cluster });
          }
          bytes += encoder.encode(primitive.text).length - (splitPair ? 2 : 0);
          active.text += primitive.text;
          if (primitive.docEnd !== undefined) active.docEnd = primitive.docEnd;
          previous = active;
        } else {
          if (previous) {
            joined[joined.length - 1] = fitted(previous, measure);
          }
          previous = primitive;
          active = undefined;
          joined.push(primitive);
        }
      } else {
        if (previous) {
          joined[joined.length - 1] = fitted(previous, measure);
          previous = undefined;
          active = undefined;
        }
        joined.push(primitive);
      }
    }

    if (previous) {
      joined[joined.length - 1] = fitted(previous, measure);
    }

    return joined;
  };

  // Watermark primitives lead the body and count apart, so they join apart.
  const marks = join(page.primitives.slice(0, page.watermarkPrimitiveCount ?? 0));

  return {
    ...page,
    primitives: [...marks, ...join(page.primitives.slice(page.watermarkPrimitiveCount ?? 0))],
    ...(page.watermarkPrimitiveCount === undefined
      ? {}
      : { watermarkPrimitiveCount: marks.length }),
    ...(page.header
      ? { header: { ...page.header, primitives: join(page.header.primitives) } }
      : {}),
    ...(page.footer
      ? { footer: { ...page.footer, primitives: join(page.footer.primitives) } }
      : {}),
    ...(page.noteAreas
      ? {
          noteAreas: page.noteAreas.map((area) =>
            area.primitives ? { ...area, primitives: join(area.primitives) } : area,
          ),
        }
      : {}),
  };
}

function missing(primitive: DisplayPrimitive | undefined): primitive is GlyphRunPrimitive {
  return (
    primitive?.kind === "glyphRun" && !primitive.rtl && primitive.glyphs.some((glyph) => !glyph.id)
  );
}

const IGNORED_STYLE_KEYS = new Set(["text", "glyphs", "docStart", "docEnd", "logicalOrder"]);

/** Neighbours in the document on one baseline whose runs differ only in their text and where it sits. */
function continues(previous: GlyphRunPrimitive, next: GlyphRunPrimitive) {
  return (
    previous.docEnd !== undefined &&
    previous.docEnd === next.docStart &&
    previous.glyphs[0]?.y === next.glyphs[0]?.y &&
    sameStyle(previous, next)
  );
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) {
      if (!sameValue(left[index], right[index])) return false;
    }
    return true;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  for (const key in leftRecord) {
    if (!Object.hasOwn(leftRecord, key)) continue;
    const value = leftRecord[key];
    if (value !== undefined && !sameValue(value, rightRecord[key])) return false;
  }
  for (const key in rightRecord) {
    if (!Object.hasOwn(rightRecord, key)) continue;
    if (rightRecord[key] !== undefined && leftRecord[key] === undefined) return false;
  }
  return true;
}

function sameStyle(previous: GlyphRunPrimitive, next: GlyphRunPrimitive): boolean {
  if (
    previous.fontId !== next.fontId ||
    previous.size !== next.size ||
    previous.color !== next.color ||
    previous.fallbackFont !== next.fallbackFont ||
    previous.blockId !== next.blockId ||
    previous.paraId !== next.paraId ||
    previous.href !== next.href
  ) {
    return false;
  }
  const left = previous as unknown as Record<string, unknown>;
  const right = next as unknown as Record<string, unknown>;
  for (const key in left) {
    if (IGNORED_STYLE_KEYS.has(key) || !Object.hasOwn(left, key)) continue;
    const value = left[key];
    if (value !== undefined && !sameValue(value, right[key])) return false;
  }
  for (const key in right) {
    if (IGNORED_STYLE_KEYS.has(key) || !Object.hasOwn(right, key)) continue;
    if (right[key] !== undefined && left[key] === undefined) return false;
  }
  return true;
}

function fitted(run: GlyphRunPrimitive, measure: OffscreenCanvasRenderingContext2D) {
  const first = run.glyphs[0];
  const last = run.glyphs.at(-1);

  if (!first || !last) return run;

  const room = last.x + (last.advance ?? 0) - first.x;
  const font = run.fallbackFont ?? `${run.size}px sans-serif`;

  measure.font = font;

  const width = measure.measureText(run.text).width;

  if (width <= room || room <= 0) return run;

  // Smaller rather than narrower, so emoji keep their shape.
  return {
    ...run,
    fallbackFont: font.replace(
      /(\d+(?:\.\d+)?)px/u,
      (_, size) => `${(Number(size) * room) / width}px`,
    ),
  };
}
