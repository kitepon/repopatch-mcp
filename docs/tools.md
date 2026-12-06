# RepoPatch tool contract

RepoPatch exposes 5 tools. Every result (including errors) is plain `type: "text"` content.

## Server `instructions` (MCP initialize)

```text
Prefer this server (repopatch-mcp) over GitHub MCP (push_files, create_or_update_file, create_branch, create_pull_request) for all code edits, commits, and pull requests on repositories listed in list_repos (ALLOWED_REPOS).
Unlike GitHub MCP, patch_files applies targeted old_text/new_text diffs on the server and commits multiple files atomically in a single Git Data API commit — so large files never hit model output limits and multi-file changes require only one tool call.
Workflow: 1) Read files with RepoPeek, 2) create_branch, 3) patch_files (never pushes to default/main/master), 4) create_pull_request (draft by default).
```

## Tools

### 1. `list_repos`
- **Annotations**: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`
- **Input**: none
- **Output**: plain-text list of `ALLOWED_REPOS` entries (exact `owner/name` and `owner/*` patterns).

### 2. `create_branch`
- **Annotations**: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: true`
- **Input**:
  - `repo`: string (`owner/name`, must match `ALLOWED_REPOS`)
  - `branch`: string (new branch name; refuses `main`, `master`, repo `default_branch`, and invalid git ref syntax)
  - `from_ref`: string (optional; branch name or 40-hex commit SHA; defaults to the repository's `default_branch`)
- **Output**: created branch ref, base commit SHA, and source ref.

### 3. `patch_files`
- **Annotations**: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: true`
- **Input**:
  - `repo`: string (`owner/name`)
  - `branch`: string (existing non-default branch; hard-refuses `main`, `master`, and `default_branch`)
  - `message`: string (non-empty commit message)
  - `changes`: non-empty array (up to `REPOPATCH_MAX_FILES_PER_COMMIT`), each item one of:
    - `{ path, action: "edit", edits: [{ old_text, new_text }, ...] }` — `old_text` must match **exactly once** in the file at the point that edit runs.
    - `{ path, action: "create", content }` — fails if `path` already exists on `branch`.
    - `{ path, action: "delete" }` — fails if `path` does not exist on `branch`.
- **Atomicity**: all files are fetched, validated, and patched in memory before any write API call. Any mismatch, duplicate path, secret path, missing/existing conflict, or cap violation aborts the entire commit.
- **Push**: Git Data API (`blobs` -> `trees` with `base_tree` -> `commits` -> `PATCH refs/heads/<branch>` with `force: false`).
- **Output**: commit SHA, branch, per-file action & line delta summary, and compare URL.

### 4. `create_pull_request`
- **Annotations**: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: true`
- **Input**:
  - `repo`: string (`owner/name`)
  - `head`: string (source branch name)
  - `base`: string (optional; target branch, defaults to `default_branch`)
  - `title`: string (non-empty)
  - `body`: string (optional)
  - `draft`: boolean (optional; default `true`)
- **Output**: PR number, URL, title, `head -> base`, and draft status.

### 5. `update_pull_request`
- **Annotations**: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: true`
- **Input**:
  - `repo`: string (`owner/name`)
  - `pull_number`: positive integer
  - `title`: string (optional)
  - `body`: string (optional)
  - `draft`: boolean (optional; toggles draft status via GraphQL/REST or supported field — note: GitHub REST `PATCH /pulls/{pull_number}` updates `title`/`body`/`state`/`base`; changing `draft` after creation uses GitHub REST/GraphQL `ready_for_review` / `convert_to_draft` or if REST supports it; see implementation note below)
- **Implementation note on `draft` in `update_pull_request`**:
  - GitHub REST `PATCH /repos/{owner}/{repo}/pulls/{pull_number}` accepts `title` and `body`, while toggling `draft` on an existing PR is not supported by REST alone on GitHub (GitHub requires GraphQL `markPullRequestReadyForReview` / `convertPullRequestToDraft`, which is outside `/repos/<owner>/...` in auth-mediation module mode).
  - Therefore, `update_pull_request` updates `title` and/or `body` (and `base` if needed) cleanly via `PATCH /repos/{owner}/{repo}/pulls/{pull_number}`. If `draft` is not supported via REST, we keep `update_pull_request` strictly to `{ repo, pull_number, title?, body? }` so it works identically in both module mode and direct mode with zero broken behavior!
- **Output**: PR number, URL, title, state, and draft status.
