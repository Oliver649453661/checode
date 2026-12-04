# Contributing to CheCode

Welcome! Whether you ran into a gnarly Windows edge case, spotted a leak or race condition, or just want to clean up a rough edge, bug reports and focused PRs are always appreciated.

## Reporting Bugs

- Take a quick look through [GitHub Issues](https://github.com/Oliver649453661/checode/issues) first to avoid duplicates.
- Share your OS, CheCode version, provider/CLI version, minimal repro steps, and redacted logs if you have them—the clearer the repro, the faster it gets fixed.
- For security vulnerabilities, please report privately via [SECURITY.md](./SECURITY.md).

## Submitting a PR

Keep PRs small, clean, and focused on one clear fix or improvement. Before opening a PR, skim [AGENTS.md](./AGENTS.md) for repo invariants (especially `DataHome` zero-C rules and `en`/`zh` i18n parity) and run the local checks:

```bash
pnpm install
vp fmt --check
vp lint
vp run typecheck
node scripts/audit-independence.ts
node scripts/i18n-check.ts
node scripts/knip-check.ts
```

In your PR description, briefly explain what broke, how you fixed it, and what you ran to verify it (screenshots help a ton for UI changes).

## Dev Environment

First-time setup and build notes live in [docs/operations/00_development.md](./docs/operations/00_development.md#first-checkout).

## License & Branding

Code contributions are licensed under the [MIT License](./LICENSE). For forks and branding rules, see [TRADEMARK.md](./TRADEMARK.md).
