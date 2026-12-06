/**
 * GitHub REST + Git Data API client.
 * Supports two transports:
 * - Module mode (REPOPATCH_MODULE_ITEMS + REPOPATCH_AUTH_SOCKET): PAT stays in the auth-mediation module.
 * - Direct mode (GITHUB_TOKEN): standard HTTPS fetch against GITHUB_API_BASE.
 */

import type { Config } from '../config.js';
import { moduleHttp, type AuthHttpMethod } from '../utils/auth-module.js';

export class GitHubApiError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

export type RepoInfo = {
  defaultBranch: string;
  htmlUrl: string;
};

export type TreeEntry = {
  path: string;
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  sha: string;
  size?: number;
};

export type NewTreeEntry =
  | { path: string; mode: '100644' | '100755'; type: 'blob'; sha: string }
  | { path: string; mode: '100644'; type: 'blob'; sha: null };

export type PullRequestInfo = {
  number: number;
  htmlUrl: string;
  title: string;
  draft: boolean;
  state: string;
  head: string;
  base: string;
};

export interface GitHubClient {
  getRepo(owner: string, name: string): Promise<RepoInfo>;
  getRef(owner: string, name: string, ref: string): Promise<{ sha: string }>;
  createRef(owner: string, name: string, branch: string, sha: string): Promise<{ ref: string; sha: string }>;
  getCommit(owner: string, name: string, sha: string): Promise<{ sha: string; treeSha: string }>;
  getTree(owner: string, name: string, treeSha: string, recursive: boolean): Promise<{ entries: TreeEntry[]; truncated: boolean }>;
  getBlob(owner: string, name: string, sha: string): Promise<{ content: Buffer; size: number }>;
  createBlob(owner: string, name: string, contentBase64: string): Promise<{ sha: string }>;
  createTree(owner: string, name: string, baseTreeSha: string, entries: NewTreeEntry[]): Promise<{ sha: string }>;
  createCommit(owner: string, name: string, message: string, treeSha: string, parentSha: string): Promise<{ sha: string; htmlUrl: string }>;
  updateRef(owner: string, name: string, branch: string, sha: string, force: false): Promise<{ sha: string }>;
  createPullRequest(
    owner: string,
    name: string,
    params: { head: string; base: string; title: string; body?: string; draft: boolean }
  ): Promise<PullRequestInfo>;
  updatePullRequest(
    owner: string,
    name: string,
    pullNumber: number,
    params: { title?: string; body?: string; base?: string }
  ): Promise<PullRequestInfo>;
}

const encodeRefPath = (ref: string): string =>
  ref
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');

function parseGitHubError(status: number, body: Buffer): string {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as { message?: string; errors?: Array<{ message?: string }> };
    const extra = parsed.errors?.map((e) => e.message).filter(Boolean).join('; ');
    if (parsed.message) {
      return extra ? `${parsed.message} (${extra})` : parsed.message;
    }
  } catch {
    // non-JSON body
  }
  return `HTTP ${status}`;
}

export class HttpGitHubClient implements GitHubClient {
  constructor(private readonly cfg: Config) {}

  private async request(
    owner: string,
    name: string,
    method: AuthHttpMethod,
    subPath: string,
    body?: unknown,
    accept = 'application/vnd.github+json'
  ): Promise<Buffer> {
    const mod = this.cfg.moduleItems.get(owner.toLowerCase());
    const jsonBody = body !== undefined ? JSON.stringify(body) : undefined;

    if (mod) {
      if (!this.cfg.authSocket) {
        throw new GitHubApiError(500, `REPOPATCH_MODULE_ITEMS configured for "${owner}" but REPOPATCH_AUTH_SOCKET is not set.`);
      }
      // Auth-module item base is https://api.github.com/repos/<owner>; path starts with /repos/<owner>/<name>...
      const path = `/repos/${mod.owner}/${encodeURIComponent(name)}${subPath}`;
      const res = await moduleHttp(this.cfg.authSocket, mod.item, { method, path, accept, body: jsonBody });
      if (res.truncated) {
        throw new GitHubApiError(502, 'Response exceeded auth-module size limit.');
      }
      if (res.status < 200 || res.status >= 300) {
        throw new GitHubApiError(res.status, parseGitHubError(res.status, res.body));
      }
      return res.body;
    }

    if (!this.cfg.githubToken) {
      throw new GitHubApiError(
        500,
        `No GitHub credential configured for "${owner}/${name}". Set GITHUB_TOKEN or configure REPOPATCH_MODULE_ITEMS + REPOPATCH_AUTH_SOCKET.`
      );
    }

    const url = `${this.cfg.githubApiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}${subPath}`;
    const headers: Record<string, string> = {
      accept,
      authorization: `Bearer ${this.cfg.githubToken}`,
      'user-agent': 'repopatch-mcp',
      'x-github-api-version': '2022-11-28',
    };
    if (jsonBody !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(url, { method, headers, body: jsonBody });
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok) {
      throw new GitHubApiError(res.status, parseGitHubError(res.status, buf));
    }
    return buf;
  }

  private async requestJson<T>(
    owner: string,
    name: string,
    method: AuthHttpMethod,
    subPath: string,
    body?: unknown
  ): Promise<T> {
    const buf = await this.request(owner, name, method, subPath, body);
    return JSON.parse(buf.toString('utf8')) as T;
  }

  async getRepo(owner: string, name: string): Promise<RepoInfo> {
    const data = await this.requestJson<{ default_branch: string; html_url: string }>(owner, name, 'GET', '');
    return { defaultBranch: data.default_branch, htmlUrl: data.html_url };
  }

  async getRef(owner: string, name: string, ref: string): Promise<{ sha: string }> {
    const data = await this.requestJson<{ object: { sha: string } }>(
      owner,
      name,
      'GET',
      `/git/ref/${encodeRefPath(ref)}`
    );
    return { sha: data.object.sha };
  }

  async createRef(owner: string, name: string, branch: string, sha: string): Promise<{ ref: string; sha: string }> {
    const data = await this.requestJson<{ ref: string; object: { sha: string } }>(owner, name, 'POST', '/git/refs', {
      ref: `refs/heads/${branch}`,
      sha,
    });
    return { ref: data.ref, sha: data.object.sha };
  }

  async getCommit(owner: string, name: string, sha: string): Promise<{ sha: string; treeSha: string }> {
    const data = await this.requestJson<{ sha: string; tree: { sha: string } }>(
      owner,
      name,
      'GET',
      `/git/commits/${encodeURIComponent(sha)}`
    );
    return { sha: data.sha, treeSha: data.tree.sha };
  }

  async getTree(
    owner: string,
    name: string,
    treeSha: string,
    recursive: boolean
  ): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
    const q = recursive ? '?recursive=1' : '';
    const data = await this.requestJson<{ tree: TreeEntry[]; truncated?: boolean }>(
      owner,
      name,
      'GET',
      `/git/trees/${encodeURIComponent(treeSha)}${q}`
    );
    return { entries: data.tree ?? [], truncated: data.truncated === true };
  }

  async getBlob(owner: string, name: string, sha: string): Promise<{ content: Buffer; size: number }> {
    const raw = await this.request(
      owner,
      name,
      'GET',
      `/git/blobs/${encodeURIComponent(sha)}`,
      undefined,
      'application/vnd.github.raw+json'
    );
    return { content: raw, size: raw.length };
  }

  async createBlob(owner: string, name: string, contentBase64: string): Promise<{ sha: string }> {
    const data = await this.requestJson<{ sha: string }>(owner, name, 'POST', '/git/blobs', {
      content: contentBase64,
      encoding: 'base64',
    });
    return { sha: data.sha };
  }

  async createTree(owner: string, name: string, baseTreeSha: string, entries: NewTreeEntry[]): Promise<{ sha: string }> {
    const data = await this.requestJson<{ sha: string }>(owner, name, 'POST', '/git/trees', {
      base_tree: baseTreeSha,
      tree: entries,
    });
    return { sha: data.sha };
  }

  async createCommit(
    owner: string,
    name: string,
    message: string,
    treeSha: string,
    parentSha: string
  ): Promise<{ sha: string; htmlUrl: string }> {
    const data = await this.requestJson<{ sha: string; html_url?: string }>(owner, name, 'POST', '/git/commits', {
      message,
      tree: treeSha,
      parents: [parentSha],
    });
    return { sha: data.sha, htmlUrl: data.html_url ?? '' };
  }

  async updateRef(owner: string, name: string, branch: string, sha: string, force: false): Promise<{ sha: string }> {
    const data = await this.requestJson<{ object: { sha: string } }>(
      owner,
      name,
      'PATCH',
      `/git/refs/heads/${encodeRefPath(branch)}`,
      { sha, force }
    );
    return { sha: data.object.sha };
  }

  async createPullRequest(
    owner: string,
    name: string,
    params: { head: string; base: string; title: string; body?: string; draft: boolean }
  ): Promise<PullRequestInfo> {
    const data = await this.requestJson<{
      number: number;
      html_url: string;
      title: string;
      draft: boolean;
      state: string;
      head: { ref: string };
      base: { ref: string };
    }>(owner, name, 'POST', '/pulls', {
      head: params.head,
      base: params.base,
      title: params.title,
      body: params.body ?? '',
      draft: params.draft,
    });
    return {
      number: data.number,
      htmlUrl: data.html_url,
      title: data.title,
      draft: data.draft,
      state: data.state,
      head: data.head.ref,
      base: data.base.ref,
    };
  }

  async updatePullRequest(
    owner: string,
    name: string,
    pullNumber: number,
    params: { title?: string; body?: string; base?: string }
  ): Promise<PullRequestInfo> {
    const payload: Record<string, string> = {};
    if (params.title !== undefined) payload.title = params.title;
    if (params.body !== undefined) payload.body = params.body;
    if (params.base !== undefined) payload.base = params.base;
    const data = await this.requestJson<{
      number: number;
      html_url: string;
      title: string;
      draft: boolean;
      state: string;
      head: { ref: string };
      base: { ref: string };
    }>(owner, name, 'PATCH', `/pulls/${pullNumber}`, payload);
    return {
      number: data.number,
      htmlUrl: data.html_url,
      title: data.title,
      draft: data.draft,
      state: data.state,
      head: data.head.ref,
      base: data.base.ref,
    };
  }
}
