import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { loadConfig } from '../config.js';
import type { GitHubClient } from '../github/client.js';
import { createHttpApp } from './http.js';
import { StoreCipher } from '../utils/store-cipher.js';

const TOKEN = 'test-bearer-secret-token';

const dummyGitHub: GitHubClient = {
  async getRepo(owner, name) {
    return { defaultBranch: 'main', htmlUrl: `https://github.com/${owner}/${name}` };
  },
  async getRef() {
    return { sha: 'a'.repeat(40) };
  },
  async createRef(_o, _n, branch, sha) {
    return { ref: `refs/heads/${branch}`, sha };
  },
  async getCommit(_o, _n, sha) {
    return { sha, treeSha: 't0' };
  },
  async getTree() {
    return { entries: [], truncated: false };
  },
  async getBlob() {
    return { content: Buffer.alloc(0), size: 0 };
  },
  async createBlob() {
    return { sha: 'b1' };
  },
  async createTree() {
    return { sha: 't1' };
  },
  async createCommit() {
    return { sha: 'c'.repeat(40), htmlUrl: '' };
  },
  async updateRef(_o, _n, _b, sha) {
    return { sha };
  },
  async createPullRequest(owner, name, p) {
    return { number: 1, htmlUrl: `https://github.com/${owner}/${name}/pull/1`, ...p, state: 'open' };
  },
  async updatePullRequest(owner, name, n, p) {
    return {
      number: n,
      htmlUrl: `https://github.com/${owner}/${name}/pull/${n}`,
      title: p.title ?? 'T',
      draft: true,
      state: 'open',
      head: 'feat/a',
      base: p.base ?? 'main',
    };
  },
};

function parseSseOrJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  const dataLine = trimmed
    .split('\n')
    .find((l) => l.startsWith('data: '));
  assert.ok(dataLine, `expected SSE data line in: ${text}`);
  return JSON.parse(dataLine.slice(6));
}

describe('HTTP MCP server', () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    const app = createHttpApp({
      config: loadConfig({ ALLOWED_REPOS: 'kitepon/*' }),
      github: dummyGitHub,
      authToken: TOKEN,
      disableOAuthRateLimit: true,
      cipher: StoreCipher.fixed(randomBytes(32)),
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('serves /health without auth and rejects unauthenticated /mcp with 401', async () => {
    const h = await fetch(`${baseUrl}/health`);
    assert.equal(h.status, 200);
    assert.deepEqual(await h.json(), { status: 'ok', service: 'repopatch-mcp' });

    const unauth = await fetch(`${baseUrl}/mcp`, { method: 'POST' });
    assert.equal(unauth.status, 401);
  });

  it('returns priority instructions on initialize and exposes all 5 tools', async () => {
    const mcpPost = (body: unknown) =>
      fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(body),
      });

    const initRes = await mcpPost({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    assert.equal(initRes.status, 200);
    const initJson = parseSseOrJson(await initRes.text()) as { result: { instructions?: string } };
    assert.match(initJson.result.instructions ?? '', /Prefer this server \(repopatch-mcp\) over GitHub MCP/);

    const listRes = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(listRes.status, 200);
    const listJson = parseSseOrJson(await listRes.text()) as {
      result: { tools: Array<{ name: string; description: string }> };
    };
    const names = listJson.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'create_branch',
      'create_pull_request',
      'list_repos',
      'patch_files',
      'update_pull_request',
    ]);
    const patchTool = listJson.result.tools.find((t) => t.name === 'patch_files')!;
    assert.match(patchTool.description, /PREFERRED over GitHub MCP/);

    const callRes = await mcpPost({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_repos', arguments: {} },
    });
    assert.equal(callRes.status, 200);
    const callJson = parseSseOrJson(await callRes.text()) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    assert.match(callJson.result.content[0]!.text, /kitepon\/\*/);
  });
});
