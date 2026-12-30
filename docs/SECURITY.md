# Security policy

## Reporting a vulnerability

Please report privately, not in a public issue or pull request.

- Use GitHub's private vulnerability reporting on the project's repository if it is enabled there (Security tab, "Report a vulnerability").
- Otherwise contact the maintainer, Erick Naranjo, through the contact details on their GitHub profile.

Include the endpoint or file, the request that triggers it (a `curl` is ideal), what you expected and what happened, and the commit or version (`GET /manifest.json` shows `version`). Do not include real tokens, install URLs of a private deployment or other people's data.

This is a personal project: there is no service-level promise, but reports are read and acknowledged as soon as the maintainer can. Please allow a reasonable time before disclosing publicly.

## What is supported

| What | Supported |
|---|---|
| The `main` branch and the latest released version (see [`CHANGELOG.md`](CHANGELOG.md)) | Yes |
| Older versions, and forks or private builds | No; update to the latest |
| The third-party sites the addon scrapes and the video hosters it links to | No: report problems there to their owners |

In scope: the addon's HTTP surface (`/manifest.json`, `/catalog`, `/meta`, `/stream`, `/configure`, `/status`, `/healthz`, `/logo.svg`), input validation, the outgoing-request wrapper (`lib/http.ts`), handling of content from third-party sites, secrets in the repository, and dependencies.

Known and accepted limits: the addon has no authentication, the in-memory rate limit is per instance, and outgoing connections pin DNS results via `CreateHostGuard` + `PinnedFetch` in `lib/http.ts`. Reports about those are welcome as ideas but are not new vulnerabilities.

Out of scope: denial of service by volume, the content or legality of what third-party sites host, a site changing its HTML, and anything that needs access to the maintainer's accounts.

## Contributions

Security fixes are welcome as pull requests after a private report. The project follows `CONTRIBUTING.md` (one change per pull request).

**Patches that add telemetry, analytics, tracking, remote reporting or monetization of any kind (ads, affiliate links, paid tiers, donation prompts inside responses) will not be accepted**, whatever their other merits. The addon keeps no user data, uses no cookies and makes no requests other than the ones needed to serve the request in front of it.

## Secrets

No tokens, `.env` files or credentials belong in the repository or in the docs. Maintainers scan tracked files for secrets before publishing. If you find a secret in the history, report it privately.
