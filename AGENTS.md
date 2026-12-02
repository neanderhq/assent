# Development guidance

- Read README.md for the pinned runtime, setup and check commands.
- Use feature branches and PRs. Keep required CI checks and branch protections
  intact. Independent, code-owner and last-push approvals are not required.
- Run `pnpm verify` and relevant production checks for code changes.
- Before Next.js changes, read the installed `node_modules/next/dist/docs/` guide.
- Keep secrets in ignored local environment files, never in source or logs.
- Update `.neander/compose.yaml` with any new runtime requirements; keep migrations
  explicit and use isolated test data when persistence is added.
- Publish approved source through Neander without bypassing protected-main rules.
- Keep the repository private until its owner authorizes release after acceptance.
