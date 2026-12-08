import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } from 'jose';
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

  it('SEC-203: Access mode and token-form mode enforce operator-bound redirect_uri and per-request token', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = await exportJWK(publicKey);
    jwk.kid = 'k1';
    const jwks = createLocalJWKSet({ keys: [jwk] });
    const jwt = await new SignJWT({ email: 'owner@example.com' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer('https://team.cloudflareaccess.com')
      .setAudience('aud-patch')
      .setExpirationTime('5m')
      .sign(privateKey);

    const dir = mkdtempSync(join(tmpdir(), 'repopatch-sec203-'));
    const accessApp = createHttpApp({
      config: loadConfig({ ALLOWED_REPOS: 'kitepon/*', REPOPATCH_DATA_DIR: dir }),
      github: dummyGitHub,
      authToken: TOKEN,
      publicUrl: 'http://127.0.0.1',
      disableOAuthRateLimit: true,
      cipher: StoreCipher.fixed(randomBytes(32)),
      access: { teamDomain: 'team.cloudflareaccess.com', aud: 'aud-patch', emails: [], jwks },
      allowedRedirectUris: ['https://allowed.example/cb'],
    });
    const srv = accessApp.listen(0, '127.0.0.1');
    await new Promise<void>((r) => srv.once('listening', r));
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    try {
      const challenge = createHash('sha256').update(randomBytes(32)).digest('base64url');
      // Valid Access JWT + unbound redirect_uri -> 4xx, no code
      const bad = await fetch(
        `${url}/authorize?${new URLSearchParams({
          client_id: 'evil',
          redirect_uri: 'https://evil.example/cb',
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 's1',
        })}`,
        { redirect: 'manual', headers: { 'cf-access-jwt-assertion': jwt } }
      );
      assert.ok(bad.status >= 400 && bad.status < 500, `expected 4xx, got ${bad.status}`);
      assert.equal(bad.headers.get('location'), null);

      // Valid Access JWT + bound redirect_uri -> 302 with code
      const ok = await fetch(
        `${url}/authorize?${new URLSearchParams({
          client_id: 'good',
          redirect_uri: 'https://allowed.example/cb',
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 's2',
        })}`,
        { redirect: 'manual', headers: { 'cf-access-jwt-assertion': jwt } }
      );
      assert.equal(ok.status, 302);
      assert.ok(new URL(ok.headers.get('location')!).searchParams.get('code'));
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }

    // Token-form mode: known client_id without token gets no code
    const formDir = mkdtempSync(join(tmpdir(), 'repopatch-sec203-form-'));
    const formApp = createHttpApp({
      config: loadConfig({ ALLOWED_REPOS: 'kitepon/*', REPOPATCH_DATA_DIR: formDir }),
      github: dummyGitHub,
      authToken: TOKEN,
      publicUrl: 'http://127.0.0.1',
      disableOAuthRateLimit: true,
      cipher: StoreCipher.fixed(randomBytes(32)),
      allowedRedirectUris: ['http://localhost/cb'],
    });
    const srv2 = formApp.listen(0, '127.0.0.1');
    await new Promise<void>((r) => srv2.once('listening', r));
    const url2 = `http://127.0.0.1:${(srv2.address() as { port: number }).port}`;
    try {
      const challenge = createHash('sha256').update(randomBytes(32)).digest('base64url');
      const q = {
        client_id: 'known-client',
        redirect_uri: 'http://localhost/cb',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 's3',
      };
      const first = await fetch(`${url2}/authorize`, {
        method: 'POST',
        redirect: 'manual',
        body: new URLSearchParams({ ...q, password: TOKEN }),
      });
      assert.equal(first.status, 302);
      const second = await fetch(`${url2}/authorize?${new URLSearchParams(q)}`, { redirect: 'manual' });
      assert.equal(second.status, 200);
      assert.equal(second.headers.get('location'), null);
      assert.match(await second.text(), /name="password"/);
    } finally {
      await new Promise<void>((r) => srv2.close(() => r()));
    }
  });

  it('SEC-205: failed first load of oauth.enc is not cached; next call after recovery succeeds', async () => {
    const key = randomBytes(32);
    const realCipher = StoreCipher.fixed(key);
    const dir = mkdtempSync(join(tmpdir(), 'repopatch-sec205-'));
    const storePath = join(dir, 'oauth.enc');
    const accessToken = 'tok-after-recovery';
    const encrypted = await realCipher.encrypt(
      Buffer.from(
        JSON.stringify({
          version: 1,
          clients: {},
          refresh: {},
          trustedClientIds: [],
          access: { [accessToken]: { clientId: 'c1', scopes: ['mcp'], resource: 'http://127.0.0.1/mcp' } },
        })
      )
    );
    writeFileSync(storePath, encrypted);

    let failFirst = true;
    const flakyCipher = new StoreCipher(async () => {
      if (failFirst) {
        failFirst = false;
        throw new Error('auth module temporarily unavailable');
      }
      return key;
    });

    const app = createHttpApp({
      config: loadConfig({ ALLOWED_REPOS: 'kitepon/*', REPOPATCH_DATA_DIR: dir }),
      github: dummyGitHub,
      authToken: TOKEN,
      publicUrl: 'http://127.0.0.1',
      disableOAuthRateLimit: true,
      oauthStorePath: storePath,
      cipher: flakyCipher,
    });
    const srv = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => srv.once('listening', r));
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    try {
      const reqOpts = {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      };
      const first = await fetch(`${url}/mcp`, reqOpts);
      assert.equal(first.status, 401);
      const second = await fetch(`${url}/mcp`, reqOpts);
      assert.equal(second.status, 200);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('startup guard refuses whitespace-only or non-64-hex REPOPATCH_TOKEN_SHA256', () => {
    for (const bad of ['   ', 'not-a-sha256']) {
      const res = spawnSync(process.execPath, ['dist/server/http.js'], {
        cwd: process.cwd(),
        env: { ...process.env, REPOPATCH_TOKEN_SHA256: bad, PORT: '0' },
        encoding: 'utf8',
      });
      assert.equal(res.status, 1);
    }
  });
});
