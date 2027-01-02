# RepoPatch architecture

RepoPatch (`repopatch-mcp`) is a lightweight, write-scoped sibling MCP server to RepoPeek (`repopeek-mcp`).
RepoPeek stays strictly read-only; RepoPatch handles targeted search-and-replace diffs, atomic multi-file commits on
non-default branches, and pull request creation/updates via the GitHub REST / Git Data API. No local git clone is kept
on disk. Every tool result is plain `type: "text"` content.

### Contracted internal consumers
- **`BellTeamMCP`** (`bellteam-mcp`): consumes `POST /mcp` (`create_branch`, `patch_files`, `create_pull_request`, `update_pull_request`; duplicate `list_repos` omitted in favor of RepoPeek) via static Bearer auth (`auth-mediation` item `http repopatch-mcp`). RepoPatch remains standalone with default-branch write refusal intact.

## Function diagram

| Module | Public functions / classes | Called by | Calls |
|---|---|---|---|
| `src/server/http.ts` | `createHttpApp(options)`, direct-run main | node (entry), tests | `loadConfig`, `createGitHubClient`, `registerTools`, `mountOAuth`, `StoreCipher.fromEnv`, `accessConfigFromEnv`, `makeAccessVerifier` |
| `src/server/oauth.ts` | `mountOAuth(app, opts)`, `McpTokenOAuthProvider`, `sha256Hex`, `publicOrigin` | `http.ts` | `readEncryptedJson`, `writeEncryptedJson`, MCP SDK auth router, `AccessVerifier` |
| `src/server/cf-access.ts` | `accessConfigFromEnv(env)`, `makeAccessVerifier(cfg)` | `http.ts` | `jose` (remote JWKS) |
| `src/utils/store-cipher.ts` | `StoreCipher` (`fixed`, `fromModule`, `fromEnv`, `encrypt`, `decrypt`) | `http.ts`, `encrypted-json.ts` | `callAuth` |
| `src/utils/auth-module.ts` | `callAuth(socket, request)`, `moduleHttp(socket, item, req)` | `store-cipher.ts`, `github/client.ts` | unix socket (auth-mediation module) |
| `src/utils/encrypted-json.ts` | `readEncryptedJson`, `writeEncryptedJson`, `writeEncryptedBytes` | `oauth.ts` | `StoreCipher`, fs |
| `src/config.ts` | `loadConfig(env)`, `matchesAllowlist`, `isSecretPath`, `globToRegExp` | `http.ts`, `github/client.ts`, `patch/engine.ts`, `tools.ts` | none |
| `src/github/client.ts` | `GitHubClient` (interface), `HttpGitHubClient`, `GitHubApiError` | `http.ts`, `tools.ts` | `fetch` (direct `GITHUB_TOKEN` mode) or `moduleHttp` (auth-mediation module mode) |
| `src/patch/engine.ts` | `ToolError`, `validateRepo`, `validatePath`, `validateBranchName`, `validateTargetBranch`, `applyEdits`, `validateChanges` | `tools.ts`, tests | `matchesAllowlist`, `isSecretPath` |
| `src/tools/tools.ts` | `listRepos`, `createBranch`, `patchFiles`, `createPullRequest`, `updatePullRequest` | `register.ts`, tests | `patch/engine.ts`, `GitHubClient` |
| `src/tools/register.ts` | `SERVER_INSTRUCTIONS`, `registerTools(server, ctx)` | `http.ts`, tests | `tools.ts`, MCP SDK `registerTool` |

The only disk writes are the encrypted OAuth store (`<data>/oauth.enc`) and optional wrapped key blob (`<data>/store-key.json`).

## Data-flow diagram

### Tool request

| Step | Where | Input | Output / failure |
|---|---|---|---|
| 1 | `POST /mcp` (Express) | JSON-RPC body (up to 4 MiB), `Authorization: Bearer` | |
| 2 | auth middleware (`oauth.ts`) | Bearer token | static token: `sha256(token) == REPOPATCH_TOKEN_SHA256`; else OAuth access token in store (resource `/mcp`, scope `mcp`). Missing/invalid: HTTP 401 + `WWW-Authenticate` |
| 3 | `http.ts` | request | new stateless `McpServer` (with `SERVER_INSTRUCTIONS`) + `StreamableHTTPServerTransport` per request |
| 4 | `register.ts` | tool name + zod-validated args | calls tool function; `ToolError` / `GitHubApiError` -> `{isError: true, content: [{type: "text"}]}` |
| 5 | `engine.ts` | `repo`, `branch`, `changes[]` | allowlist check (`ALLOWED_REPOS`), branch syntax & `main`/`master` refusal, path syntax & secret-path refusal, duplicate-path & file/size cap checks |
| 6 | `tools.ts` + `GitHubClient` | validated args | fetches repo metadata (`default_branch` hard-refusal check), optional `from_ref` base commit (or existing branch HEAD), commit, tree, and target blobs; validates optional `pull_request` title/base before any write |
| 7 | `engine.ts` (`applyEdits`) | file text + `edits[]` | verifies each `old_text` matches **uniquely (exactly once)**; applies edits sequentially in memory; any failure aborts the entire batch before any write API call |
| 8 | `GitHubClient` (Git Data API) | blobs, tree, commit, ref, optional PR | `POST /git/blobs` -> `POST /git/trees` (with `base_tree`; `sha: null` for deletions) -> `POST /git/commits` -> `POST /git/refs` (single non-forced branch creation when `from_ref` is given) or `PATCH /git/refs/heads/<branch>` with **`force: false`** -> optional `POST /pulls` (`draft: true` default) |
| 9 | response | plain text | commit SHA, per-file summary, compare URL / PR number & URL |

### GitHub API transport (dual mode)

| Mode | When used | Credential handling |
|---|---|---|
| Module mode | owner matches `REPOPATCH_MODULE_ITEMS` (`owner=item`) and `REPOPATCH_AUTH_SOCKET` is set | sends `{op: "http", name: item, method, path, headers, body?}` over Unix socket; auth-mediation module attaches the write-scoped fine-grained PAT (`Contents: Read and write`, `Pull requests: Read and write`). No PAT enters RepoPatch. Retries only when the request was never sent (`ENOENT`/`ECONNREFUSED`/pre-send timeout/`DOWN_MESSAGE`); timed-out non-idempotent writes (`POST`/`PATCH`/`PUT`) are never retried after send. |
| Direct mode | owner not in `REPOPATCH_MODULE_ITEMS` | uses `GITHUB_TOKEN` env var via `fetch` against `GITHUB_API_BASE` (`https://api.github.com`). Missing token fails with a clear configuration error. |

### OAuth store & public HTTP surface

Identical to RepoPeek:
- `POST /mcp` (Bearer, stateless Streamable HTTP), `GET`/`DELETE /mcp` (405), `GET /health` (open, `{"status":"ok","service":"repopatch-mcp"}`).
- `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, `/register`, `/authorize`, `/token`, `/revoke`.
- `/authorize` and `/register` accept only exact `redirect_uri` values listed in `REPOPATCH_OAUTH_ALLOWED_REDIRECT_URIS` (empty = fail closed, HTTP 403, no code minted). `/authorize` uses Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`) when `REPOPATCH_ACCESS_TEAM_DOMAIN` + `REPOPATCH_ACCESS_AUD` are set (fail closed); otherwise shared token form checked against `REPOPATCH_TOKEN_SHA256` on every authorization request (no permanent `client_id` bypass).
- Encrypted OAuth store at `<data>/oauth.enc` (`RPT1` + iv + tag + AES-256-GCM ciphertext), key wrapped by auth-mediation (`aad: repopatch-mcp:store-key`) or `REPOPATCH_STORE_KEY`. Failed initial loads are never cached so recovery succeeds without restart.

## Safety defaults (named protections)

| Protection | Mechanism |
|---|---|
| overwriting existing state (default branch) | `patch_files` hard-refuses `main`, `master`, and the repository's live `default_branch` from GitHub API; `updateRef` hard-codes `force: false` (fast-forward only, never force-push) |
| overwriting existing state (partial/ambiguous edits) | `applyEdits` requires exact unique match (count === 1) for every `old_text`; `create` refuses existing paths; any error in any file aborts before any Git Data API write |
| wrong-target access | `ALLOWED_REPOS` empty or unset refuses every repo; `owner/name` or `owner/*` (case-insensitive); repo/branch/path syntax validated before any API call |
| secret exposure / tampering | secret path patterns (`.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `*.p12`, `*.pfx`, `credentials.json`, plus operator `REPOPATCH_SECRET_PATTERNS`) are unconditionally refused at every segment for `create`, `edit`, and `delete`. `*secret*` alone is exempt only for terminal non-dot regular files matching `/^(?!\.).+\.(?:c4|machine\.json)$/iu` (non-terminal segments stay refused); `hasPrivateKey()` (aligned with BellTeam `src/member-secrets.mjs`) aborts the atomic batch before any GitHub write when `create` content, `edit` original, or `edit` patched content of a `.c4`/`.machine.json` file holds private-key material (`delete` remains allowed). PAT never logged or included in errors; module mode keeps PAT outside container |
| resource exhaustion / runaway commits | per-commit caps: `REPOPATCH_MAX_FILES_PER_COMMIT` (default 20), `REPOPATCH_MAX_FILE_BYTES` (default 512 KiB), `REPOPATCH_MAX_TOTAL_BYTES` (default 2 MiB) |
| unauthenticated access | server refuses to start unless trimmed `REPOPATCH_TOKEN_SHA256` is 64 hex chars; `/mcp` without valid Bearer returns 401; `/authorize` & `/register` require `redirect_uri` in `REPOPATCH_OAUTH_ALLOWED_REDIRECT_URIS` (empty = fail closed) and token-form mode requires the token on every authorization |

## Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `ALLOWED_REPOS` | empty (refuse all) | comma-separated `owner/name` or `owner/*` |
| `REPOPATCH_MODULE_ITEMS` | empty | comma-separated `owner=item` for auth-mediation module mode |
| `GITHUB_TOKEN` | unset | direct-mode GitHub PAT (`Contents: write`, `Pull requests: write`) for owners not in `REPOPATCH_MODULE_ITEMS` |
| `GITHUB_API_BASE` | `https://api.github.com` | GitHub REST API origin |
| `REPOPATCH_DATA_DIR` | `./data` (`/data` in Docker) | `oauth.enc`, `store-key.json` |
| `REPOPATCH_SECRET_PATTERNS` | empty | extra comma-separated secret path globs |
| `REPOPATCH_MAX_FILES_PER_COMMIT` | `20` | max files per `patch_files` call |
| `REPOPATCH_MAX_FILE_BYTES` | `524288` | max single-file size in bytes (512 KiB) |
| `REPOPATCH_MAX_TOTAL_BYTES` | `2097152` | max total payload bytes per commit (2 MiB) |
| `REPOPATCH_TOKEN_SHA256` | required | SHA-256 hex of the shared Bearer token |
| `REPOPATCH_PUBLIC_URL` | `http://localhost:<PORT>` | public origin advertised in OAuth metadata |
| `REPOPATCH_ACCESS_TEAM_DOMAIN`, `REPOPATCH_ACCESS_AUD`, `REPOPATCH_ACCESS_EMAILS` | unset | Cloudflare Access gate on `/authorize` |
| `REPOPATCH_OAUTH_ALLOWED_REDIRECT_URIS` | empty (refuse all OAuth `/authorize` & `/register`) | comma-separated exact OAuth `redirect_uri` allowlist bound by the operator |
| `REPOPATCH_AUTH_SOCKET` | unset | auth-mediation caller socket (OAuth store key wrap/unwrap + module-mode GitHub HTTP) |
| `REPOPATCH_WRAP_KEY_NAME` | unset | auth-mediation wrap key name |
| `REPOPATCH_STORE_KEY` | unset | base64 32-byte OAuth store key when no auth socket is used |
| `PORT` | `39231` | HTTP port |
