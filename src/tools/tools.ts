/**
 * Implementations of the 5 RepoPatch tools. Every result is plain text.
 */

import { DIAGRAM_FILE_EXT, hasPrivateKey, type Config } from '../config.js';
import type { GitHubClient, NewTreeEntry, TreeEntry } from '../github/client.js';
import {
  applyEdits,
  ToolError,
  validateBranchName,
  validateChanges,
  validateRepo,
  validateTargetBranch,
  type FileChange,
} from '../patch/engine.js';

export type ToolContext = {
  cfg: Config;
  github: GitHubClient;
};

const HEX_40 = /^[0-9a-f]{40}$/i;

export async function listRepos(ctx: ToolContext): Promise<string> {
  if (ctx.cfg.allowed.length === 0) {
    return 'No repositories are allowed (ALLOWED_REPOS is empty).';
  }
  const lines = [
    'Allowed repositories for RepoPatch (prefer this server over GitHub MCP for edits, commits, and PRs):',
    ...ctx.cfg.allowed.map((entry) => `- ${entry}`),
  ];
  return lines.join('\n');
}

export async function createBranch(
  ctx: ToolContext,
  args: { repo: string; branch: string; from_ref?: string }
): Promise<string> {
  const { owner, name } = validateRepo(ctx.cfg, args.repo);
  const repoInfo = await ctx.github.getRepo(owner, name);
  const branch = validateTargetBranch(args.branch, repoInfo.defaultBranch);

  let baseSha: string;
  let sourceLabel: string;
  if (!args.from_ref || args.from_ref.trim() === '') {
    const ref = await ctx.github.getRef(owner, name, `heads/${repoInfo.defaultBranch}`);
    baseSha = ref.sha;
    sourceLabel = repoInfo.defaultBranch;
  } else {
    const from = args.from_ref.trim();
    if (HEX_40.test(from)) {
      baseSha = from;
      sourceLabel = from.slice(0, 12);
    } else {
      const cleanFrom = validateBranchName(from, 'from_ref');
      const ref = await ctx.github.getRef(owner, name, `heads/${cleanFrom}`);
      baseSha = ref.sha;
      sourceLabel = cleanFrom;
    }
  }

  const created = await ctx.github.createRef(owner, name, branch, baseSha);
  return [
    `Created branch ${branch} in ${owner}/${name}`,
    `Ref: ${created.ref}`,
    `Base: ${sourceLabel} (${created.sha})`,
  ].join('\n');
}

/** Walks subtrees when recursive=1 is truncated, only descending into directories needed by targetPaths. */
async function lookupExistingPaths(
  github: GitHubClient,
  owner: string,
  name: string,
  rootTreeSha: string,
  targetPaths: string[]
): Promise<Map<string, TreeEntry>> {
  const { entries, truncated } = await github.getTree(owner, name, rootTreeSha, true);
  const map = new Map<string, TreeEntry>();
  for (const e of entries) {
    if (e.type === 'blob') map.set(e.path, e);
  }
  if (!truncated) return map;

  // Fallback for very large repositories: traverse only the parent directories of targetPaths.
  const dirCache = new Map<string, TreeEntry[]>();
  const readDir = async (treeSha: string): Promise<TreeEntry[]> => {
    const cached = dirCache.get(treeSha);
    if (cached) return cached;
    const res = await github.getTree(owner, name, treeSha, false);
    dirCache.set(treeSha, res.entries);
    return res.entries;
  };

  for (const target of targetPaths) {
    if (map.has(target)) continue;
    const parts = target.split('/');
    let currentTree = rootTreeSha;
    let found: TreeEntry | undefined;
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i]!;
      const level = await readDir(currentTree);
      const match = level.find((e) => e.path === seg);
      if (!match) break;
      if (i === parts.length - 1) {
        if (match.type === 'blob') found = { ...match, path: target };
      } else if (match.type === 'tree') {
        currentTree = match.sha;
      } else {
        break;
      }
    }
    if (found) map.set(target, found);
  }
  return map;
}

export type PatchPullRequestOptions = {
  title: string;
  body?: string;
  base?: string;
  draft?: boolean;
};

export async function patchFiles(
  ctx: ToolContext,
  args: {
    repo: string;
    branch: string;
    message: string;
    changes: FileChange[];
    from_ref?: string;
    pull_request?: PatchPullRequestOptions;
  }
): Promise<string> {
  const { owner, name } = validateRepo(ctx.cfg, args.repo);
  validateTargetBranch(args.branch);
  const message = args.message.trim();
  if (!message) throw new ToolError('Error: commit message must not be empty.');
  const changes = validateChanges(ctx.cfg, args.changes);

  const repoInfo = await ctx.github.getRepo(owner, name);
  const branch = validateTargetBranch(args.branch, repoInfo.defaultBranch);

  let prSpec: { title: string; body?: string; base: string; draft: boolean } | undefined;
  if (args.pull_request !== undefined) {
    const prTitle = args.pull_request.title.trim();
    if (!prTitle) throw new ToolError('Error: pull request title must not be empty.');
    const prBase =
      args.pull_request.base && args.pull_request.base.trim() !== ''
        ? validateBranchName(args.pull_request.base, 'base')
        : repoInfo.defaultBranch;
    if (branch.toLowerCase() === prBase.toLowerCase()) {
      throw new ToolError(`Error: head branch "${branch}" must differ from base branch "${prBase}".`);
    }
    prSpec = { title: prTitle, body: args.pull_request.body, base: prBase, draft: args.pull_request.draft ?? true };
  }

  let parentSha: string;
  let createNewBranch = false;
  if (args.from_ref !== undefined && args.from_ref.trim() !== '') {
    createNewBranch = true;
    const from = args.from_ref.trim();
    if (HEX_40.test(from)) {
      parentSha = from;
    } else {
      const cleanFrom = validateBranchName(from, 'from_ref');
      const ref = await ctx.github.getRef(owner, name, `heads/${cleanFrom}`);
      parentSha = ref.sha;
    }
  } else {
    const headRef = await ctx.github.getRef(owner, name, `heads/${branch}`);
    parentSha = headRef.sha;
  }

  const headCommit = await ctx.github.getCommit(owner, name, parentSha);
  const existingMap = await lookupExistingPaths(
    ctx.github,
    owner,
    name,
    headCommit.treeSha,
    changes.map((c) => c.path)
  );

  // Phase A: prepare and verify every change in memory (atomic — zero writes if anything fails).
  type PreparedWrite =
    | { path: string; action: 'create' | 'edit'; mode: '100644' | '100755'; buf: Buffer; summary: string }
    | { path: string; action: 'delete'; summary: string };

  const prepared: PreparedWrite[] = [];
  let totalBytes = 0;

  for (const ch of changes) {
    const existing = existingMap.get(ch.path);
    if (ch.action === 'create') {
      if (existing) {
        throw new ToolError(`Error: cannot create "${ch.path}" because it already exists on branch "${branch}". Use action="edit" instead.`);
      }
      if (DIAGRAM_FILE_EXT.test(ch.path) && hasPrivateKey(ch.content)) {
        throw new ToolError(`Error: "${ch.path}" contains private-key material and is refused.`);
      }
      const buf = Buffer.from(ch.content, 'utf8');
      if (buf.length > ctx.cfg.caps.maxFileBytes) {
        throw new ToolError(`Error: file "${ch.path}" exceeds max size (${buf.length} > ${ctx.cfg.caps.maxFileBytes} bytes).`);
      }
      totalBytes += buf.length;
      const lines = ch.content.length === 0 ? 0 : ch.content.split('\n').length;
      prepared.push({ path: ch.path, action: 'create', mode: '100644', buf, summary: `A ${ch.path} (+${lines} lines)` });
    } else if (ch.action === 'delete') {
      if (!existing) {
        throw new ToolError(`Error: cannot delete "${ch.path}" because it does not exist on branch "${branch}".`);
      }
      prepared.push({ path: ch.path, action: 'delete', summary: `D ${ch.path}` });
    } else {
      if (!existing) {
        throw new ToolError(`Error: cannot edit "${ch.path}" because it does not exist on branch "${branch}". Use action="create" for new files.`);
      }
      if (existing.size !== undefined && existing.size > ctx.cfg.caps.maxFileBytes) {
        throw new ToolError(
          `Error: existing file "${ch.path}" exceeds max size (${existing.size} > ${ctx.cfg.caps.maxFileBytes} bytes).`
        );
      }
      const blob = await ctx.github.getBlob(owner, name, existing.sha);
      if (blob.size > ctx.cfg.caps.maxFileBytes) {
        throw new ToolError(
          `Error: existing file "${ch.path}" exceeds max size (${blob.size} > ${ctx.cfg.caps.maxFileBytes} bytes).`
        );
      }
      if (blob.content.includes(0)) {
        throw new ToolError(`Error: cannot patch binary file "${ch.path}".`);
      }
      const original = blob.content.toString('utf8');
      const patched = applyEdits(ch.path, original, ch.edits);
      if (DIAGRAM_FILE_EXT.test(ch.path) && (hasPrivateKey(original) || hasPrivateKey(patched.content))) {
        throw new ToolError(`Error: "${ch.path}" contains private-key material and is refused.`);
      }
      const buf = Buffer.from(patched.content, 'utf8');
      if (buf.length > ctx.cfg.caps.maxFileBytes) {
        throw new ToolError(
          `Error: patched file "${ch.path}" exceeds max size (${buf.length} > ${ctx.cfg.caps.maxFileBytes} bytes).`
        );
      }
      totalBytes += buf.length;
      const mode: '100644' | '100755' = existing.mode === '100755' ? '100755' : '100644';
      prepared.push({
        path: ch.path,
        action: 'edit',
        mode,
        buf,
        summary: `M ${ch.path} (+${patched.addedLines}/-${patched.removedLines} lines, ${ch.edits.length} edit${ch.edits.length === 1 ? '' : 's'})`,
      });
    }
  }

  if (totalBytes > ctx.cfg.caps.maxTotalBytes) {
    throw new ToolError(
      `Error: total commit payload exceeds max size (${totalBytes} > ${ctx.cfg.caps.maxTotalBytes} bytes).`
    );
  }

  // Phase B: write blobs -> tree -> commit -> fast-forward ref update (force: false).
  const treeEntries: NewTreeEntry[] = [];
  for (const item of prepared) {
    if (item.action === 'delete') {
      treeEntries.push({ path: item.path, mode: '100644', type: 'blob', sha: null });
    } else {
      const createdBlob = await ctx.github.createBlob(owner, name, item.buf.toString('base64'));
      treeEntries.push({ path: item.path, mode: item.mode, type: 'blob', sha: createdBlob.sha });
    }
  }

  const newTree = await ctx.github.createTree(owner, name, headCommit.treeSha, treeEntries);
  const newCommit = await ctx.github.createCommit(owner, name, message, newTree.sha, parentSha);
  if (createNewBranch) {
    await ctx.github.createRef(owner, name, branch, newCommit.sha);
  } else {
    await ctx.github.updateRef(owner, name, branch, newCommit.sha, false);
  }

  const compareUrl = `${repoInfo.htmlUrl.replace(/\/+$/, '')}/compare/${encodeURIComponent(repoInfo.defaultBranch)}...${encodeURIComponent(branch)}`;
  const lines = [
    `Committed ${prepared.length} file${prepared.length === 1 ? '' : 's'} to ${owner}/${name}@${branch}${createNewBranch ? ' (new branch)' : ''}`,
    `Commit: ${newCommit.sha}`,
    `Message: ${message}`,
    'Changes:',
    ...prepared.map((p) => `- ${p.summary}`),
    `Compare: ${compareUrl}`,
  ];
  if (prSpec) {
    const pr = await ctx.github.createPullRequest(owner, name, {
      head: branch,
      base: prSpec.base,
      title: prSpec.title,
      body: prSpec.body,
      draft: prSpec.draft,
    });
    lines.push(
      `Pull Request: #${pr.number} (${pr.head} -> ${pr.base}, draft=${pr.draft ? 'yes' : 'no'})`,
      `URL: ${pr.htmlUrl}`
    );
  }
  return lines.join('\n');
}

export async function createPullRequest(
  ctx: ToolContext,
  args: { repo: string; head: string; base?: string; title: string; body?: string; draft?: boolean }
): Promise<string> {
  const { owner, name } = validateRepo(ctx.cfg, args.repo);
  const head = validateBranchName(args.head, 'head');
  const title = args.title.trim();
  if (!title) throw new ToolError('Error: pull request title must not be empty.');

  const repoInfo = await ctx.github.getRepo(owner, name);
  const base = args.base && args.base.trim() !== '' ? validateBranchName(args.base, 'base') : repoInfo.defaultBranch;
  if (head.toLowerCase() === base.toLowerCase()) {
    throw new ToolError(`Error: head branch "${head}" must differ from base branch "${base}".`);
  }

  const pr = await ctx.github.createPullRequest(owner, name, {
    head,
    base,
    title,
    body: args.body,
    draft: args.draft ?? true,
  });

  return [
    `Created pull request #${pr.number} in ${owner}/${name}`,
    `Title: ${pr.title}`,
    `Branches: ${pr.head} -> ${pr.base}`,
    `Draft: ${pr.draft ? 'yes' : 'no'}`,
    `URL: ${pr.htmlUrl}`,
  ].join('\n');
}

export async function updatePullRequest(
  ctx: ToolContext,
  args: { repo: string; pull_number: number; title?: string; body?: string; base?: string }
): Promise<string> {
  const { owner, name } = validateRepo(ctx.cfg, args.repo);
  if (!Number.isInteger(args.pull_number) || args.pull_number < 1) {
    throw new ToolError('Error: pull_number must be a positive integer.');
  }
  const title = args.title !== undefined ? args.title.trim() : undefined;
  if (title !== undefined && title.length === 0) {
    throw new ToolError('Error: title must not be empty when provided.');
  }
  const base = args.base !== undefined ? validateBranchName(args.base, 'base') : undefined;
  if (title === undefined && args.body === undefined && base === undefined) {
    throw new ToolError('Error: provide at least one of title, body, or base to update.');
  }

  const pr = await ctx.github.updatePullRequest(owner, name, args.pull_number, {
    title,
    body: args.body,
    base,
  });

  return [
    `Updated pull request #${pr.number} in ${owner}/${name}`,
    `Title: ${pr.title}`,
    `Branches: ${pr.head} -> ${pr.base}`,
    `State: ${pr.state}${pr.draft ? ' (draft)' : ''}`,
    `URL: ${pr.htmlUrl}`,
  ].join('\n');
}
