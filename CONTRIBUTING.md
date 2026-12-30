# Contributing

Thanks for contributing! Keep changes focused, minimal, and consistent with the existing architecture.

## Pull Request Checklist

- **One change per PR.** Split unrelated refactors, fixes, or features into separate PRs.
- **Reuse existing helpers.** Follow the patterns already in `lib/` (`http.ts`, `validate.ts`, `providers.ts`, `diskCache.ts`, `safeUnpack.ts`, `streamParsing.ts`).
- **Verify locally.** Run `npm run typecheck` and `npm test` before submitting.
- **Understand your diff.** Whether written manually or assisted by AI tools, review every changed line before opening a PR.
- **Respect privacy and scope.** Do not add telemetry, analytics, tracking, monetization, credentials, or adult (`+18`) site sections.

## Development Workflow

1. Create a feature branch from `main` (never commit directly to `main`).
2. Keep code comments and commit messages in English; match the language of the document you edit.
3. Mark new behavior clearly where it extends upstream code.
4. For security vulnerabilities, do **not** open a public issue — follow [`docs/SECURITY.md`](docs/SECURITY.md).

## Helpful References

- [`docs/development.md`](docs/development.md) — setup, adding providers, and conventions
- [`docs/architecture.md`](docs/architecture.md) — request lifecycle and module layout
- [`docs/api.md`](docs/api.md) — HTTP endpoints and cache headers
