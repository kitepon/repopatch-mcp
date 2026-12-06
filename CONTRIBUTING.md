# Contributing to RepoPatch

Thank you for your interest in contributing to **RepoPatch (`repopatch-mcp`)**.

## Design Principles

- **Keep the surface minimal:** RepoPatch intentionally exposes **5 write-scoped tools** (`list_repos`, `create_branch`, `patch_files`, `create_pull_request`, `update_pull_request`). Read-only browsing and search belong in [RepoPeek](https://github.com/kitepon/repopeek-mcp).
- **Safety defaults are non-negotiable:** Default-branch refusal, `force: false`, unique-match verification, `ALLOWED_REPOS`, and secret-path protection must never be weakened.
- **Plain-text contract:** Every tool result (errors included) must be plain `type: "text"` content.
- **Update diagrams with code:** Changes to architecture or tool contracts must update [docs/architecture.md](docs/architecture.md) and [docs/tools.md](docs/tools.md) in the same PR.

## Local Checks

Before opening a pull request, run:

```sh
npm ci
npm run lint
npm run typecheck
npm run build
npm test
```
