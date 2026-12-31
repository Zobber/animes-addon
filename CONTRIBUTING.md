# Contributing

Thanks for your interest in contributing to **Animes**! Keep changes focused, minimal, and consistent with the existing codebase.

## Guidelines

- **One change per PR.** Split unrelated fixes, refactors, or features into separate pull requests.
- **Reuse existing helpers.** Follow the patterns already in `lib/` (`http.ts`, `validate.ts`, `providers.ts`, `diskCache.ts`, `safeUnpack.ts`, `streamParsing.ts`).
- **Verify locally.** Run `npm run typecheck` and `npm run build` before submitting, and test your changes against a local server (`PORT=5414 node dist/index.js`).
- **Review your diff.** Check every changed line before opening a PR.
- **Respect privacy and scope.** Do not add telemetry, analytics, tracking, monetization, hardcoded credentials, or adult (`+18`) sections.

## Workflow

1. Fork the repository and create a feature branch from `main`.
2. Keep code, identifiers, comments, and commit messages in English.
3. Open a pull request with a clear summary of what changed and why.
4. For security issues, please report them privately via GitHub's private vulnerability reporting instead of opening a public issue.
