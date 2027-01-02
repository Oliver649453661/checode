// Preserve spaces and charge signs when converting raised or lowered numbers.
export function scriptNumber(tagName: string, text: string): string | null {
  const tag = tagName.toLowerCase();
  if ((tag !== "sup" && tag !== "sub") || !/^\s*[\d+−-][\d+−\s-]*$/u.test(text)) return null;
  const glyphs = tag === "sup" ? "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻" : "₀₁₂₃₄₅₆₇₈₉₊₋";
  return text.replace(/\S/gu, (char) => glyphs[/\d/u.test(char) ? +char : char === "+" ? 10 : 11]!);
}
