# CheCode Engineering Guide

CheCode (`@cheche/*`) is an independent, MIT-licensed full-stack control plane for coding agents. A Node + Effect v4 HTTP/WebSocket server orchestrates provider CLIs and SDKs (Codex, Claude Code, Cursor, Grok Build, OpenCode, Antigravity, Kiro, Pi, Muse Code, fx, and ACP agents) across **web**, **desktop** (Electron), and **mobile** (Expo / React Native) clients.

## Core Invariants

1. **Product & Service Independence**:
   - Local desktop, CLI (`che`), and web clients must run cleanly with zero cloud credentials configured (`.env` optional; Clerk, Relay, and telemetry disabled by default).
   - Never introduce runtime dependencies on upstream infrastructure (`upstream-domain`, `upstream-workers-cache`, `upstream-chat-saas`, `legacy-chat-saas`) or hardcode live third-party SaaS publishable keys in tracked defaults.
   - Preserve third-party open-source attribution in `LICENSE`, `TRADEMARK.md`, `packaging/licenses/notices.config.json`, and `apps/{mobile,web}/deps/README.md`.
2. **Unified `DataHome` & Safe Coexistence**:
   - Resolve state directories exclusively through `packages/shared/src/DataHome.ts` (`--base-dir` > `CHECODE_DATA_HOME` > `CHECODE_HOME` > `CHE_HOME` > sticky `location.json` > non-`C:` initialization on Windows).
   - Never switch away from an existing `location.json` based on fluctuating disk free space, and never silently create an empty fallback database when a configured data drive is offline.
   - Keep Dual Brand Icons intact: Pastel Capsule frosted-glass `C` (`CheCodeAppIcon`) inside UI surfaces, and locked 2A V4 icon (`assets/prod/che-black-windows.ico`) for OS window/tray/installer surfaces.
3. **Performance & Multi-Surface Parity**:
   - Wire changes belong in `packages/contracts`; shared client connection/state logic lives in `packages/client-runtime`.
   - Every user-facing string in `apps/{web,mobile}/src` and `packages/client-runtime/src` must be wrapped with `gt-react` / `gt-i18n` and have 100% key parity across `en.json` and `zh.json` (`node scripts/i18n-check.ts`).

## Safety Rules While Working in This Repo

1. **Never kill processes by broad pattern**: Never run `pkill -f` or `pgrep | kill` against worktree or binary names. Kill only PIDs you spawned and recorded directly.
2. **Never mutate live user data**: Never point tests or dev servers at a user's real `~/.che/userdata` or Windows `DataHome`. Tests must create isolated temp directories.
3. **Never bake localhost origins into web bundles**: Leave `VITE_HTTP_URL` and `VITE_WS_URL` unset in dev so Vite's single-origin proxy handles `/api`, `/ws`, `/oauth`, and `/.well-known`.

## Architecture Map

- `apps/server` — Effect v4 WebSocket/HTTP server, SQLite event-sourced orchestration (`apps/server/src/orchestration-v2`), managed provider recipes, MCP server, and `che` CLI.
- `apps/web` — React 19 + Vite UI shared by browser and Electron desktop.
- `apps/desktop` — Electron main/preload shell, native window/tray integration, WSL bridge, and NSIS/DMG/Linux packaging (`apps/desktop/resources/installer.nsh`).
- `apps/mobile` — Expo / React Native iOS & Android client with native modules (`che-terminal`, `che-highlights`, `che-composer-editor`, `che-native-controls`).
- `apps/marketing` — Static Astro site (`en` and `zh-Hans`).
- `packages/contracts` — Effect `Schema` wire contracts and RPC permission scopes.
- `packages/shared` — Subpath-exported runtime utilities (`DataHome`, `shell`, `relayJwt`, `themePalettes`).
- `packages/client-runtime` — Shared DPoP/Clerk/direct connection supervisor and Atom state runtime.
- `packages/provider-*` — Transactional `provider-setup` installer and per-provider adapters.
- `infra/relay` — Optional self-hosted Cloudflare Worker + Hyperdrive/Postgres relay (`RELAY_DEFAULT_MANAGED_TUNNEL_LIMIT` + `relay_managed_tunnel_limits`).

### Internal Docs by Area

| Area                                       | Read first                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture & orchestration               | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md)                                                                                          |
| Server Effect services & errors            | [02_effect-services.md](docs/internals/02_effect-services.md)                                                                                                                                     |
| Providers & ACP                            | [03_providers.md](docs/internals/03_providers.md)                                                                                                                                                 |
| Auth, MCP, guest links, assets, security   | [04_environment-auth.md](docs/internals/04_environment-auth.md), [SECURITY.md](SECURITY.md)                                                                                                       |
| Remote routes, peer links, previews        | [05_remote.md](docs/internals/05_remote.md)                                                                                                                                                       |
| Cheche Connect & self-hosted relay         | [06_che-connect.md](docs/internals/06_che-connect.md)                                                                                                                                             |
| Server updates & crash recovery            | [07_server-updates.md](docs/internals/07_server-updates.md)                                                                                                                                       |
| Telemetry & analytics                      | [08_product-analytics.md](docs/internals/08_product-analytics.md)                                                                                                                                 |
| Client connection & sync runtime           | [09_connection-runtime.md](docs/internals/09_connection-runtime.md)                                                                                                                               |
| Web UI primitives, styles & React Compiler | [10_web-ui.md](docs/internals/10_web-ui.md)                                                                                                                                                       |
| Mobile layout, navigation & dev lifecycle  | [11_mobile-layout.md](docs/internals/11_mobile-layout.md), [12_mobile-navigation.md](docs/internals/12_mobile-navigation.md), [13_mobile-development.md](docs/internals/13_mobile-development.md) |
| Translations & UI copy                     | [14_i18n.md](docs/internals/14_i18n.md)                                                                                                                                                           |
| Writing & reviewing tests                  | [15_testing.md](docs/internals/15_testing.md)                                                                                                                                                     |
| Wire budgets, server metrics & perf        | [16_performance-regressions.md](docs/internals/16_performance-regressions.md)                                                                                                                     |
| Repo & package scripts                     | [17_scripts.md](docs/internals/17_scripts.md)                                                                                                                                                     |

## Verification & Code Conventions

- Run targeted tests with `vp test run <files>`, typechecks with `vp run typecheck`, lint with `vp lint`, unused-export audit with `node scripts/knip-check.ts`, i18n parity with `node scripts/i18n-check.ts`, and independence audit with `node scripts/audit-independence.ts`.
- Server services use `Effect.fn("Service.operation")` and structured `Schema.TaggedError` types; tests use `@effect/vitest` (`it.effect(...)`) rather than manual `Effect.runPromise`.
- Client mutations go through `createEnvironmentRpcCommand` with scopes declared in `CLIENT_GUARDED_RPC_SCOPES`.
- Keep JSDoc/code comments concise (1–4 lines max, explaining non-obvious invariants only; `checode/no-low-value-comments` enforces this).
