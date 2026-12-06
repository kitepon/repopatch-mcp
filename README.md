# RepoPatch (`repopatch-mcp`)

Lightweight, write-scoped MCP server for targeted search-and-replace diffs, atomic multi-file commits on non-default branches, and pull requests on GitHub repositories. Sibling to [RepoPeek](https://github.com/kitepon/repopeek-mcp) (read-only).

## Why RepoPatch?

GitHub MCP's `push_files` and `create_or_update_file` require sending the full contents of every edited file. On large files, LLM output caps truncate edits or force fragmented pushes. RepoPatch applies targeted `old_text` -> `new_text` diffs (with unique-match verification) on the server and commits multiple files atomically via the GitHub Git Data API in a single tool call.

## Tools

| Tool | Purpose |
|---|---|
| `list_repos` | List repositories allowed by `ALLOWED_REPOS` |
| `create_branch` | Create a non-default branch from a ref (default: repository `default_branch`) |
| `patch_files` | Atomically edit (`old_text` -> `new_text`), create, or delete multiple files in one commit (`force: false`) |
| `create_pull_request` | Open a pull request (`draft: true` by default) |
| `update_pull_request` | Update an existing pull request's title, body, or base branch |

## Safety Defaults

- Hard-refuses direct pushes to `main`, `master`, and the repository's live `default_branch`.
- Hard-codes `force: false` on ref updates (fast-forward only).
- Enforces `ALLOWED_REPOS` (`owner/name` or `owner/*`; empty = refuse all).
- Refuses modifying secret paths (`.env`, `.env.*`, `*.pem`, `*.key`, `*secret*`, `id_rsa*`, `id_ed25519*`, `*.p12`, `*.pfx`, `credentials.json`, plus `REPOPATCH_SECRET_PATTERNS`).
- Caps files per commit (default 20), single-file size (default 512 KiB), and total commit payload (default 2 MiB).
- Atomic batch validation: any mismatch or guard violation aborts before any write API call.

## Quick Start

```bash
npm ci
npm run build
ALLOWED_REPOS=myorg/myrepo \
GITHUB_TOKEN=github_pat_... \
REPOPATCH_TOKEN_SHA256=$(printf '%s' 'my-mcp-secret' | sha256sum | cut -d' ' -f1) \
REPOPATCH_STORE_KEY=$(openssl rand -base64 32) \
npm start
```

See [docs/architecture.md](docs/architecture.md) and [docs/tools.md](docs/tools.md) for full details.

## License

MIT
