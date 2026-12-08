# Mobile forked dependencies

Change a tarball in this directory through its open-source fork, never with a pnpm patch: `.pnpmfile.cjs` fails the install when `patchedDependencies` names one, since replacing the tarball would silently drop the patch. Native clients need rebuilding whenever either dependency changes.

Provenance note: The vendored tarballs below retain their original upstream MIT licenses (`Copyright (c) Software Mansion`) and embedded `package/t3-fork.json` metadata recording the exact upstream base commits. Do not strip third-party `LICENSE` files or alter `t3-fork.json` inside existing tarballs without building from a dedicated fork commit.

## `react-native-screens` (`react-native-screens-5.0.0-t3.63.tgz`)

Built from the open-source [`react-native-screens` fork](https://github.com/pingdotgg/react-native-screens) (upstream [software-mansion/react-native-screens](https://github.com/software-mansion/react-native-screens), MIT License). Each archive includes compiled JS, TypeScript declarations, native iOS/Android source, `LICENSE`, and `t3-fork.json` recording its exact version, source commit, and upstream base.

When maintaining a CheCode-specific native screens fork (`5.0.0-che.N`), sync with upstream, tag `che-v<version>`, pack from a clean checkout with the fork's pinned Yarn, update `apps/mobile/package.json`, and run `pnpm install`.

## `react-native-enriched-markdown` (`react-native-enriched-markdown-1.2.0-t3.21-cc403e25.tgz`)

Built from the open-source [`enriched-markdown` fork](https://github.com/pingdotgg/enriched-markdown/tree/t3/mobile-tarball-compact) (upstream [software-mansion/enriched-markdown](https://github.com/software-mansion/enriched-markdown), MIT License). Its `t3-fork.json` records source commit `cc403e25` and upstream base, carrying upstream-submitted patches for read-aloud text highlighting ([#1218](https://github.com/software-mansion/enriched-markdown/pull/1218)), invalid inline math wrapping, clipboard link metadata ([#962](https://github.com/software-mansion/enriched-markdown/pull/962)), development-host autolinks ([#961](https://github.com/software-mansion/enriched-markdown/pull/961)), Windows backslash path preservation ([#1105](https://github.com/software-mansion/enriched-markdown/pull/1105)), `~` strikethrough ([#6](https://github.com/software-mansion-labs/md4c/pull/6)), `\(…\)` / `\[…\]` math delimiters ([#1043](https://github.com/software-mansion/enriched-markdown/pull/1043)), `<br>` table-cell line breaks ([#1144](https://github.com/software-mansion/enriched-markdown/pull/1144)), Android nested code-block measurement ([#1145](https://github.com/software-mansion/enriched-markdown/pull/1145)), iOS tiled code-block rendering ([#1238](https://github.com/software-mansion/enriched-markdown/pull/1238)), iOS blockquote long-press backgrounds ([#1232](https://github.com/software-mansion/enriched-markdown/pull/1232)), and iOS `ui-monospace` SF Mono resolution ([#1251](https://github.com/software-mansion/enriched-markdown/pull/1251)).

When rebuilding from your own fork (`1.2.0-che.N-<shortsha>.tgz`), run `yarn install --immutable` and `yarn workspace react-native-enriched-markdown prepare` in the fork checkout, pack the archive with its 8-char commit suffix, update both `apps/mobile/package.json` and `pnpm-workspace.yaml` (`allowBuilds`), and run `pnpm install` to refresh `pnpm-lock.yaml`.
