# Changelog

All notable changes to **RepoPatch (`repopatch-mcp`)** will be documented in this file.

## [0.1.0] - 2026-12-06

### Added
- Write-scoped MCP server over Streamable HTTP (`/mcp`, stateless) with 5 tools: `list_repos`, `create_branch`, `patch_files`, `create_pull_request`, and `update_pull_request`.
- Targeted `old_text -> new_text` diff engine with server-side unique-match verification and atomic single-commit push via the GitHub Git Data API (`force: false`).
- Safety guards: hard refusal for `main`/`master`/`default_branch`, `ALLOWED_REPOS` allowlist, secret-path blocks, and per-commit file/size caps.
- Server-level MCP `instructions` and tool descriptions guiding clients to prefer RepoPatch over GitHub MCP for `ALLOWED_REPOS`.
- Dual GitHub transport: direct `GITHUB_TOKEN` mode and optional auth-mediation module mode (zero-PAT container).
- Bearer token verification (SHA-256 only), OAuth 2.1 (DCR + PKCE S256) with AES-256-GCM encrypted store, and optional Cloudflare Access JWT verification on `/authorize`.
- Docker Compose setup, deploy script, unit & HTTP integration tests, and GitHub Actions CI.
