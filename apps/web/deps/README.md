# Web forked dependencies

## `@pierre/words` (`pierre-words-0.2.2-t3.4-7c04b7f1.tgz`)

Built from the open-source [`pierre` fork](https://github.com/pingdotgg/pierre) of [pierrecomputer/pierre](https://github.com/pierrecomputer/pierre) (MIT / Apache-2.0). Its `package/t3-fork.json` records source commit `7c04b7f1` and upstream base; preserve the embedded license and provenance metadata intact. All fork options default to off so default output matches upstream:

- `singleTilde: false`: only `~~` strikes.
- `windowsPaths`: backslashes in Windows drive paths stay intact.
- `codeMeta`: code fence info after the language becomes `data-meta`.
- `sourcePositions`: `data-sourcepos` byte ranges on list items, links, images, code blocks, math, and directives.
- `directives`: named `remark-directive` text and leaf directives.
- `escapeHtml`: raw HTML renders as escaped text.
- `leadingWhitespace`: spaces at the start of paragraph lines render in `data-leading-whitespace` spans.
- `texDelimiters`: with `math`, `\(…\)` and `\[…\]` parse as math alongside `llm-math`.
- `autolinkBoundaries`: end ASCII bare URLs before CJK/Arabic punctuation and keep trailing `_`/`~` when not closing emphasis.

When rebuilding from your own fork (`0.2.2-che.N-<shortsha>.tgz`), bump `packages/words/package.json`, run `moon run words:build` (or `node scripts/build.ts && tsdown`) and `npm pack` in `packages/words`, update `apps/web/package.json`, and run `pnpm install`. Never patch a local `.tgz` dependency via `patchedDependencies`.
