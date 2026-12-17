import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { moduleHttp } from './auth-module.js';

describe('auth-module non-idempotent retry guard', () => {
  it('does NOT retry a timed-out POST after the request was sent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'repopatch-auth-test-'));
    const sockPath = join(dir, 'auth.sock');
    let connections = 0;
    const server = createServer((sock) => {
      connections++;
      // Read the request and intentionally stall without replying to trigger timeout after send.
      sock.resume();
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      await assert.rejects(
        () =>
          moduleHttp(
            sockPath,
            'github-kitepon',
            { method: 'POST', path: '/repos/kitepon/app/pulls', body: '{"title":"t"}' },
            { timeoutMs: 80, backoffMs: [10, 10, 10] }
          ),
        /timed out after sending request/
      );
      assert.equal(connections, 1);
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('still retries when the socket is unavailable (request never sent)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'repopatch-auth-missing-'));
    const sockPath = join(dir, 'missing.sock');
    try {
      await assert.rejects(
        () =>
          moduleHttp(
            sockPath,
            'github-kitepon',
            { method: 'POST', path: '/repos/kitepon/app/pulls', body: '{}' },
            { timeoutMs: 50, backoffMs: [10, 10] }
          ),
        /socket unavailable \(ENOENT\)/
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
