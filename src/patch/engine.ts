/**
 * Pure validation and search-and-replace patch engine.
 */

import { isSecretPath, matchesAllowlist, REPO_NAME, type Config } from '../config.js';

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export type TextEdit = {
  old_text: string;
  new_text: string;
};

export type FileChange =
  | { path: string; action: 'edit'; edits: TextEdit[] }
  | { path: string; action: 'create'; content: string }
  | { path: string; action: 'delete' };

const PROTECTED_BRANCHES = new Set(['main', 'master']);

export function validateRepo(cfg: Config, repo: string): { owner: string; name: string } {
  const trimmed = repo.trim();
  if (!REPO_NAME.test(trimmed)) {
    throw new ToolError(`Error: invalid repository name "${repo}". Expected "owner/name".`);
  }
  const [owner, name] = trimmed.split('/') as [string, string];
  if (name === '.' || name === '..') {
    throw new ToolError(`Error: invalid repository name "${repo}".`);
  }
  if (!matchesAllowlist(cfg.allowed, trimmed)) {
    throw new ToolError(
      cfg.allowed.length === 0
        ? 'Error: no repositories are allowed (ALLOWED_REPOS is empty).'
        : `Error: repository "${trimmed}" is not in ALLOWED_REPOS.`
    );
  }
  return { owner, name };
}

/** Validates a git branch name (without refs/heads/). */
export function validateBranchName(branch: string, label = 'branch'): string {
  const trimmed = branch.trim();
  if (!trimmed) throw new ToolError(`Error: ${label} must not be empty.`);
  if (
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.startsWith('.') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('.lock') ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed.includes('@{') ||
    /[\s~^:?*[\\]/.test(trimmed) ||
    Array.from(trimmed).some((ch) => {
      const code = ch.charCodeAt(0);
      return code < 0x20 || code === 0x7f;
    }) ||
    trimmed.split('/').some((seg) => seg === '' || seg.startsWith('.') || seg.endsWith('.lock'))
  ) {
    throw new ToolError(`Error: invalid ${label} name "${branch}".`);
  }
  return trimmed;
}

/** Hard-refuses main, master, and the repository's default_branch. */
export function validateTargetBranch(branch: string, defaultBranch?: string): string {
  const clean = validateBranchName(branch, 'branch');
  const lower = clean.toLowerCase();
  if (PROTECTED_BRANCHES.has(lower)) {
    throw new ToolError(`Error: direct push to protected branch "${clean}" is refused. Create a feature branch first.`);
  }
  if (defaultBranch && lower === defaultBranch.toLowerCase()) {
    throw new ToolError(
      `Error: direct push to default branch "${defaultBranch}" is refused. Create a feature branch first.`
    );
  }
  return clean;
}

/** Validates a repository-relative file path and refuses secret paths. */
export function validatePath(cfg: Config, rawPath: string): string {
  const path = rawPath.trim();
  if (!path) throw new ToolError('Error: file path must not be empty.');
  if (path.startsWith('/') || path.endsWith('/') || path.includes('\\') || path.includes('\0')) {
    throw new ToolError(`Error: invalid file path "${rawPath}". Use a relative POSIX path.`);
  }
  const segments = path.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw new ToolError(`Error: invalid file path "${rawPath}".`);
  }
  if (isSecretPath(cfg.secretPatterns, path)) {
    throw new ToolError(`Error: modifying secret path "${path}" is refused.`);
  }
  return path;
}

/** Counts line delta of replacing oldText with newText (informational summary). */
function countLines(s: string): number {
  if (s.length === 0) return 0;
  return s.split('\n').length;
}

/** Applies edits sequentially; every old_text must match uniquely (exactly once). */
export function applyEdits(
  path: string,
  original: string,
  edits: TextEdit[]
): { content: string; addedLines: number; removedLines: number } {
  if (edits.length === 0) {
    throw new ToolError(`Error: edits for "${path}" must not be empty.`);
  }
  let current = original;
  let addedLines = 0;
  let removedLines = 0;

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!;
    if (edit.old_text.length === 0) {
      throw new ToolError(`Error: edit #${i + 1} for "${path}" has empty old_text.`);
    }
    const first = current.indexOf(edit.old_text);
    if (first === -1) {
      throw new ToolError(
        `Error: edit #${i + 1} for "${path}" failed — old_text was not found. Re-read the file and verify exact whitespace/indentation.`
      );
    }
    const second = current.indexOf(edit.old_text, first + 1);
    if (second !== -1) {
      let count = 2;
      let pos = current.indexOf(edit.old_text, second + 1);
      while (pos !== -1) {
        count++;
        pos = current.indexOf(edit.old_text, pos + 1);
      }
      throw new ToolError(
        `Error: edit #${i + 1} for "${path}" failed — old_text matched ${count} times (must match uniquely). Include more surrounding lines.`
      );
    }
    current = current.slice(0, first) + edit.new_text + current.slice(first + edit.old_text.length);
    removedLines += countLines(edit.old_text);
    addedLines += countLines(edit.new_text);
  }

  return { content: current, addedLines, removedLines };
}

/** Pre-validates a batch of file changes before making any GitHub API calls. */
export function validateChanges(cfg: Config, changes: FileChange[]): FileChange[] {
  if (changes.length === 0) {
    throw new ToolError('Error: changes must contain at least one file.');
  }
  if (changes.length > cfg.caps.maxFilesPerCommit) {
    throw new ToolError(
      `Error: too many files in one commit (${changes.length} > max ${cfg.caps.maxFilesPerCommit}).`
    );
  }
  const seen = new Set<string>();
  const normalized: FileChange[] = [];
  for (const ch of changes) {
    const path = validatePath(cfg, ch.path);
    const key = path.toLowerCase();
    if (seen.has(key)) {
      throw new ToolError(`Error: duplicate path "${path}" in changes.`);
    }
    seen.add(key);
    if (ch.action === 'create') {
      const bytes = Buffer.byteLength(ch.content, 'utf8');
      if (bytes > cfg.caps.maxFileBytes) {
        throw new ToolError(
          `Error: created file "${path}" exceeds max size (${bytes} > ${cfg.caps.maxFileBytes} bytes).`
        );
      }
      normalized.push({ path, action: 'create', content: ch.content });
    } else if (ch.action === 'edit') {
      if (ch.edits.length === 0) {
        throw new ToolError(`Error: edits for "${path}" must not be empty.`);
      }
      normalized.push({ path, action: 'edit', edits: ch.edits });
    } else {
      normalized.push({ path, action: 'delete' });
    }
  }
  return normalized;
}
