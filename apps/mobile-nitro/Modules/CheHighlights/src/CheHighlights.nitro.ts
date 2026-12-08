import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/CheHighlights";

/** apps/mobile's @pierre/highlights lexer (modules/che-highlights), compiled to C with wasm2c. */
@iOS({
  language: "c++",
  implementation: { include: '"HybridCheHighlights.hpp"', className: "HybridCheHighlights" },
})
@Android({
  language: "c++",
  implementation: { include: '"HybridCheHighlights.hpp"', className: "HybridCheHighlights" },
})
export declare class CheHighlights extends HybridObject {
  public constructor();

  /**
   * Lexes `source` with @pierre/highlights language `language`. Returns
   * `(endUtf16, tokenId)` uint32 pairs, where token ID 0xffffffff ends a line,
   * or undefined when the lexer could not run.
   */
  tokenize(source: string, language: number): ArrayBuffer | undefined;
}
