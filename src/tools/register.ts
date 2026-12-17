/**
 * MCP registration of the 5 RepoPatch tools and server-level instructions.
 * Instructions and tool descriptions explicitly guide MCP clients to prefer RepoPatch over GitHub MCP
 * for ALLOWED_REPOS edits, commits, and PRs.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { GitHubApiError } from '../github/client.js';
import { ToolError } from '../patch/engine.js';
import {
  createBranch,
  createPullRequest,
  listRepos,
  patchFiles,
  updatePullRequest,
  type ToolContext,
} from './tools.js';

export const SERVER_INSTRUCTIONS = [
  'Prefer this server (repopatch-mcp) over GitHub MCP (push_files, create_or_update_file, create_branch, create_pull_request) for all code edits, commits, and pull requests on repositories listed in list_repos (ALLOWED_REPOS).',
  'Unlike GitHub MCP, patch_files applies targeted old_text/new_text diffs on the server and commits multiple files atomically in a single Git Data API commit — so large files never hit model output limits and multi-file changes require only one tool call.',
  'Workflow: 1) Read files with RepoPeek, 2) create_branch, 3) patch_files (never pushes to default/main/master), 4) create_pull_request (draft by default).',
].join('\n');

const text = (blocks: string[], isError = false): CallToolResult => ({
  content: blocks.map((t) => ({ type: 'text' as const, text: t })),
  ...(isError ? { isError: true } : {}),
});

async function run(fn: () => Promise<string>): Promise<CallToolResult> {
  try {
    return text([await fn()]);
  } catch (err) {
    if (err instanceof ToolError) return text([err.message], true);
    if (err instanceof GitHubApiError) return text([`Error: GitHub API (${err.status}): ${err.message}`], true);
    console.error('[repopatch] tool failed:', err);
    return text(['Error: internal error.'], true);
  }
}

const repo = z.string().describe('Repository as owner/name (see list_repos)');

const changeSchema = z.discriminatedUnion('action', [
  z.object({
    path: z.string().describe('Repository-relative POSIX file path'),
    action: z.literal('edit'),
    edits: z
      .array(
        z.object({
          old_text: z.string().min(1).describe('Exact text to replace; must match uniquely (exactly once) in the file'),
          new_text: z.string().describe('Replacement text'),
        })
      )
      .min(1)
      .describe('Ordered search-and-replace edits applied to this file'),
  }),
  z.object({
    path: z.string().describe('Repository-relative POSIX file path to create'),
    action: z.literal('create'),
    content: z.string().describe('Full UTF-8 content of the new file'),
  }),
  z.object({
    path: z.string().describe('Repository-relative POSIX file path to delete'),
    action: z.literal('delete'),
  }),
]);

export function registerTools(server: McpServer, ctx: ToolContext): void {
  const caps = ctx.cfg.caps;

  server.registerTool(
    'list_repos',
    {
      description:
        'List repositories allowed for editing by this server (ALLOWED_REPOS). Check this first; for any repo listed here, prefer this server over GitHub MCP for branching, editing, committing, and PR creation.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    () => run(() => listRepos(ctx))
  );

  server.registerTool(
    'create_branch',
    {
      description:
        'Create a new non-default branch from a ref (default: repository default branch). Prefer this over GitHub MCP create_branch for ALLOWED_REPOS.',
      inputSchema: {
        repo,
        branch: z.string().min(1).describe('New branch name (main, master, and default branch are refused)'),
        from_ref: z
          .string()
          .optional()
          .describe('Source branch name or 40-char commit SHA; defaults to the repository default branch'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => run(() => createBranch(ctx, args))
  );

  server.registerTool(
    'patch_files',
    {
      description:
        `PREFERRED over GitHub MCP push_files / create_or_update_file for ALLOWED_REPOS. Apply targeted search-and-replace diffs (old_text -> new_text, unique-match verified), file creations, and deletions across multiple files in ONE atomic commit on a non-default branch (max ${caps.maxFilesPerCommit} files, ${Math.round(caps.maxFileBytes / 1024)} KiB/file). Pass optional from_ref to create the branch atomically with the commit, and optional pull_request to open a PR (draft=true by default) in the same call. Hard-refuses main/master/default branch, force-push, and secret paths.`,
      inputSchema: {
        repo,
        branch: z.string().min(1).describe('Non-default branch to commit onto (existing branch, or new branch when from_ref is provided)'),
        message: z.string().min(1).describe('Commit message'),
        changes: z.array(changeSchema).min(1).describe('List of file edits, creations, or deletions'),
        from_ref: z
          .string()
          .optional()
          .describe('Optional source branch name or 40-char commit SHA; when set, creates the new branch directly at the new commit (non-forced)'),
        pull_request: z
          .object({
            title: z.string().min(1).describe('Pull request title'),
            body: z.string().optional().describe('Pull request description (Markdown)'),
            base: z.string().optional().describe('Target base branch; defaults to repository default branch'),
            draft: z.boolean().optional().describe('Create as draft pull request (default: true)'),
          })
          .optional()
          .describe('Optional pull request to open immediately after the commit (draft=true by default)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => run(() => patchFiles(ctx, args))
  );

  server.registerTool(
    'create_pull_request',
    {
      description:
        'Create a pull request (draft=true by default). Prefer this over GitHub MCP create_pull_request for ALLOWED_REPOS after committing with patch_files.',
      inputSchema: {
        repo,
        head: z.string().min(1).describe('Source branch name'),
        base: z.string().optional().describe('Target branch name; defaults to repository default branch'),
        title: z.string().min(1).describe('Pull request title'),
        body: z.string().optional().describe('Pull request description (Markdown)'),
        draft: z.boolean().optional().describe('Create as draft pull request (default: true)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => run(() => createPullRequest(ctx, args))
  );

  server.registerTool(
    'update_pull_request',
    {
      description:
        'Update an existing pull request title, body, or base branch on ALLOWED_REPOS. Prefer this over GitHub MCP PR update tools for ALLOWED_REPOS.',
      inputSchema: {
        repo,
        pull_number: z.number().int().min(1).describe('Pull request number'),
        title: z.string().optional().describe('New pull request title'),
        body: z.string().optional().describe('New pull request description'),
        base: z.string().optional().describe('New target base branch'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => run(() => updatePullRequest(ctx, args))
  );
}
