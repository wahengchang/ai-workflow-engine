# AWE development

- Run with Node.js 22 to match GitHub Actions. Run `npm run check` and `npm run test:distribution` in the worktree before opening a Draft PR.
- Read [the maintenance guide](docs/maintenance.md) for compatibility checks when touching paths, processes, caching, or command quoting. Report which platforms and checks you actually ran.
- Follow [the PR template](.github/pull_request_template.md) and link the Issue with `Closes #<number>`. Keep private workflow inputs, credentials, and generated `.awe` artifacts out of the PR.
- Leave merging, releases, deployment, and npm publication to the maintainer.
