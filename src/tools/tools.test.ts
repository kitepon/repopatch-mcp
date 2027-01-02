import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../config.js';
import type { GitHubClient, NewTreeEntry, PullRequestInfo, TreeEntry } from '../github/client.js';
import { createBranch, createPullRequest, listRepos, patchFiles, updatePullRequest } from './tools.js';

function makeMockGitHub(files: Record<string, { content: Buffer; mode?: string }>, defaultBranch = 'main') {
  const writes: Array<{ op: string; args: unknown }> = [];
  const blobs = new Map<string, Buffer>();
  const treeEntries: TreeEntry[] = [];
  let seq = 1;

  for (const [path, f] of Object.entries(files)) {
    const sha = `blob_${seq++}`;
    blobs.set(sha, f.content);
    treeEntries.push({ path, mode: f.mode ?? '100644', type: 'blob', sha, size: f.content.length });
  }

  const client: GitHubClient = {
    async getRepo(owner, name) {
      return { defaultBranch, htmlUrl: `https://github.com/${owner}/${name}` };
    },
    async getRef(_o, _n, ref) {
      return { sha: ref === `heads/${defaultBranch}` ? '1'.repeat(40) : '2'.repeat(40) };
    },
    async createRef(_o, _n, branch, sha) {
      writes.push({ op: 'createRef', args: { branch, sha } });
      return { ref: `refs/heads/${branch}`, sha };
    },
    async getCommit(_o, _n, sha) {
      return { sha, treeSha: 'tree_root' };
    },
    async getTree() {
      return { entries: treeEntries, truncated: false };
    },
    async getBlob(_o, _n, sha) {
      const buf = blobs.get(sha)!;
      return { content: buf, size: buf.length };
    },
    async createBlob(_o, _n, contentBase64) {
      const sha = `new_blob_${seq++}`;
      writes.push({ op: 'createBlob', args: { sha, decoded: Buffer.from(contentBase64, 'base64').toString('utf8') } });
      return { sha };
    },
    async createTree(_o, _n, baseTreeSha, entries: NewTreeEntry[]) {
      writes.push({ op: 'createTree', args: { baseTreeSha, entries } });
      return { sha: 'new_tree_sha' };
    },
    async createCommit(_o, _n, message, treeSha, parentSha) {
      writes.push({ op: 'createCommit', args: { message, treeSha, parentSha } });
      return { sha: 'c'.repeat(40), htmlUrl: 'https://github.com/kitepon/app/commit/cccc' };
    },
    async updateRef(_o, _n, branch, sha, force) {
      writes.push({ op: 'updateRef', args: { branch, sha, force } });
      return { sha };
    },
    async createPullRequest(owner, name, params): Promise<PullRequestInfo> {
      writes.push({ op: 'createPullRequest', args: params });
      return {
        number: 42,
        htmlUrl: `https://github.com/${owner}/${name}/pull/42`,
        title: params.title,
        draft: params.draft,
        state: 'open',
        head: params.head,
        base: params.base,
      };
    },
    async updatePullRequest(owner, name, pullNumber, params): Promise<PullRequestInfo> {
      writes.push({ op: 'updatePullRequest', args: { pullNumber, params } });
      return {
        number: pullNumber,
        htmlUrl: `https://github.com/${owner}/${name}/pull/${pullNumber}`,
        title: params.title ?? 'Existing',
        draft: true,
        state: 'open',
        head: 'feat/x',
        base: params.base ?? defaultBranch,
      };
    },
  };

  return { client, writes };
}

const cfg = loadConfig({ ALLOWED_REPOS: 'kitepon/*' });

describe('RepoPatch tools', () => {
  it('listRepos lists ALLOWED_REPOS', async () => {
    const { client } = makeMockGitHub({});
    const out = await listRepos({ cfg, github: client });
    assert.match(out, /kitepon\/\*/);
  });

  it('createBranch creates branch from default branch and refuses main', async () => {
    const { client, writes } = makeMockGitHub({});
    const out = await createBranch({ cfg, github: client }, { repo: 'kitepon/app', branch: 'feat/test' });
    assert.match(out, /Created branch feat\/test/);
    assert.equal(writes.length, 1);
    await assert.rejects(
      () => createBranch({ cfg, github: client }, { repo: 'kitepon/app', branch: 'main' }),
      /protected branch/
    );
  });

  it('patchFiles atomically edits (including 65KB file), creates, and deletes in 1 commit with force:false', async () => {
    const bigPrefix = '// line\n'.repeat(8200); // ~65KB
    const bigFile = `${bigPrefix}export const target = "old";\n`;
    const { client, writes } = makeMockGitHub({
      'src/large.mjs': { content: Buffer.from(bigFile, 'utf8'), mode: '100755' },
      'old.txt': { content: Buffer.from('bye\n', 'utf8') },
    });

    const out = await patchFiles(
      { cfg, github: client },
      {
        repo: 'kitepon/app',
        branch: 'feat/big-patch',
        message: 'Patch large file, add new, delete old',
        changes: [
          { path: 'src/large.mjs', action: 'edit', edits: [{ old_text: 'target = "old"', new_text: 'target = "new"' }] },
          { path: 'src/added.ts', action: 'create', content: 'export const x = 1;\n' },
          { path: 'old.txt', action: 'delete' },
        ],
      }
    );

    assert.match(out, /Committed 3 files to kitepon\/app@feat\/big-patch/);
    assert.match(out, /M src\/large\.mjs/);
    assert.match(out, /A src\/added\.ts/);
    assert.match(out, /D old\.txt/);

    const treeWrite = writes.find((w) => w.op === 'createTree')!.args as { entries: NewTreeEntry[] };
    assert.equal(treeWrite.entries[0]!.mode, '100755'); // preserved executable bit
    assert.equal(treeWrite.entries[2]!.sha, null); // deletion

    const refWrite = writes.find((w) => w.op === 'updateRef')!.args as { force: boolean };
    assert.equal(refWrite.force, false);
  });

  it('patchFiles aborts with ZERO write calls if any file fails validation', async () => {
    const { client, writes } = makeMockGitHub({
      'a.ts': { content: Buffer.from('const a = 1;\n', 'utf8') },
      'b.ts': { content: Buffer.from('const b = 2;\n', 'utf8') },
    });

    await assert.rejects(
      () =>
        patchFiles(
          { cfg, github: client },
          {
            repo: 'kitepon/app',
            branch: 'feat/fail',
            message: 'should abort',
            changes: [
              { path: 'a.ts', action: 'edit', edits: [{ old_text: 'const a = 1;', new_text: 'const a = 2;' }] },
              { path: 'b.ts', action: 'edit', edits: [{ old_text: 'NON_EXISTENT', new_text: 'x' }] },
            ],
          }
        ),
      /not found/
    );
    assert.equal(writes.length, 0);
  });

  it('patchFiles refuses custom default_branch and binary files', async () => {
    const { client, writes } = makeMockGitHub(
      { 'bin.dat': { content: Buffer.from([0x89, 0x50, 0x00, 0x47]) } },
      'trunk'
    );
    await assert.rejects(
      () =>
        patchFiles(
          { cfg, github: client },
          {
            repo: 'kitepon/app',
            branch: 'trunk',
            message: 'nope',
            changes: [{ path: 'x.txt', action: 'create', content: 'hi' }],
          }
        ),
      /default branch/
    );
    await assert.rejects(
      () =>
        patchFiles(
          { cfg, github: client },
          {
            repo: 'kitepon/app',
            branch: 'feat/bin',
            message: 'nope',
            changes: [{ path: 'bin.dat', action: 'edit', edits: [{ old_text: 'P', new_text: 'Q' }] }],
          }
        ),
      /binary file/
    );
    assert.equal(writes.length, 0);
  });

  it('createPullRequest defaults draft=true and updatePullRequest updates title/body', async () => {
    const { client } = makeMockGitHub({});
    const pr = await createPullRequest(
      { cfg, github: client },
      { repo: 'kitepon/app', head: 'feat/x', title: 'Add feature' }
    );
    assert.match(pr, /#42/);
    assert.match(pr, /Draft: yes/);

    const updated = await updatePullRequest(
      { cfg, github: client },
      { repo: 'kitepon/app', pull_number: 42, title: 'Updated title', body: 'Details' }
    );
    assert.match(updated, /Updated pull request #42/);
    assert.match(updated, /Title: Updated title/);
  });

  it('B8: patchFiles supports optional from_ref (single non-forced createRef) and pull_request (draft=true default)', async () => {
    const { client, writes } = makeMockGitHub({
      'a.ts': { content: Buffer.from('const a = 1;\n', 'utf8') },
    });
    const out = await patchFiles(
      { cfg, github: client },
      {
        repo: 'kitepon/app',
        branch: 'feat/one-shot',
        from_ref: 'main',
        message: 'One-shot commit and PR',
        changes: [{ path: 'a.ts', action: 'edit', edits: [{ old_text: 'const a = 1;', new_text: 'const a = 2;' }] }],
        pull_request: { title: 'One-shot PR', body: 'Body text' },
      }
    );
    assert.match(out, /Committed 1 file to kitepon\/app@feat\/one-shot \(new branch\)/);
    assert.match(out, /Pull Request: #42 \(feat\/one-shot -> main, draft=yes\)/);
    assert.match(out, /URL: https:\/\/github\.com\/kitepon\/app\/pull\/42/);
    assert.ok(writes.some((w) => w.op === 'createRef'));
    assert.ok(!writes.some((w) => w.op === 'updateRef'));
    assert.ok(writes.some((w) => w.op === 'createPullRequest'));

    // Default branch is still refused before any write even when from_ref + pull_request are passed
    const { client: c2, writes: w2 } = makeMockGitHub({ 'a.ts': { content: Buffer.from('x\n', 'utf8') } });
    await assert.rejects(
      () =>
        patchFiles(
          { cfg, github: c2 },
          {
            repo: 'kitepon/app',
            branch: 'main',
            from_ref: 'main',
            message: 'nope',
            changes: [{ path: 'a.ts', action: 'edit', edits: [{ old_text: 'x', new_text: 'y' }] }],
            pull_request: { title: 'nope' },
          }
        ),
      /protected branch/
    );
    assert.equal(w2.length, 0);
  });

  it('allows clean *secret* diagram create/edit/delete and blocks private-key material in .c4/.machine.json with zero writes', async () => {
    const fakeKey = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA1234567890abcdef', '-----END RSA PRIVATE KEY-----'].join('\n');
    const { client, writes } = makeMockGitHub({
      'src/secret-request.machine.json': { content: Buffer.from('{"id":"secret-req","initial":"idle"}\n', 'utf8') },
      'docs/leaked-secret.c4': { content: Buffer.from(`model {\n  // ${fakeKey}\n}\n`, 'utf8') },
    });

    const ok = await patchFiles(
      { cfg, github: client },
      {
        repo: 'kitepon/app',
        branch: 'feat/diagrams',
        message: 'Update clean diagram files',
        changes: [
          { path: 'src/secret-request.machine.json', action: 'edit', edits: [{ old_text: '"idle"', new_text: '"open"' }] },
          { path: 'docs/architecture/modules/secrets.c4', action: 'create', content: 'model {}\n' },
          { path: 'docs/leaked-secret.c4', action: 'delete' },
        ],
      }
    );
    assert.match(ok, /Committed 3 files/);
    assert.ok(writes.length > 0);

    const { client: c2, writes: w2 } = makeMockGitHub({
      'src/secret-request.machine.json': { content: Buffer.from('{"id":"secret-req","initial":"idle"}\n', 'utf8') },
      'docs/leaked-secret.c4': { content: Buffer.from(`model {\n  // ${fakeKey}\n}\n`, 'utf8') },
    });
    // create with key material
    await assert.rejects(
      () =>
        patchFiles(
          { cfg, github: c2 },
          {
            repo: 'kitepon/app',
            branch: 'feat/fail-key',
            message: 'nope',
            changes: [{ path: 'src/new-secret.machine.json', action: 'create', content: fakeKey }],
          }
        ),
      /private-key material/
    );
    // edit introducing key material
    await assert.rejects(
      () =>
        patchFiles(
          { cfg, github: c2 },
          {
            repo: 'kitepon/app',
            branch: 'feat/fail-key',
            message: 'nope',
            changes: [{ path: 'src/secret-request.machine.json', action: 'edit', edits: [{ old_text: '"idle"', new_text: JSON.stringify(fakeKey) }] }],
          }
        ),
      /private-key material/
    );
    // edit touching file whose original already has key material
    await assert.rejects(
      () =>
        patchFiles(
          { cfg, github: c2 },
          {
            repo: 'kitepon/app',
            branch: 'feat/fail-key',
            message: 'nope',
            changes: [{ path: 'docs/leaked-secret.c4', action: 'edit', edits: [{ old_text: 'model {', new_text: 'model { // x' }] }],
          }
        ),
      /private-key material/
    );
    assert.equal(w2.length, 0);
  });
});
