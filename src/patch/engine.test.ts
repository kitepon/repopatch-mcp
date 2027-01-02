import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DIAGRAM_FILE_EXT, loadConfig } from '../config.js';
import {
  applyEdits,
  ToolError,
  validateBranchName,
  validateChanges,
  validatePath,
  validateRepo,
  validateTargetBranch,
} from './engine.js';

const cfg = loadConfig({
  ALLOWED_REPOS: 'kitepon/*,quolu/demo',
  REPOPATCH_MAX_FILES_PER_COMMIT: '3',
  REPOPATCH_MAX_FILE_BYTES: '1024',
  REPOPATCH_MAX_TOTAL_BYTES: '2048',
});

describe('validateRepo', () => {
  it('accepts exact and wildcard matches (case-insensitive)', () => {
    assert.deepEqual(validateRepo(cfg, 'Kitepon/BellTeam'), { owner: 'Kitepon', name: 'BellTeam' });
    assert.deepEqual(validateRepo(cfg, 'quolu/demo'), { owner: 'quolu', name: 'demo' });
  });

  it('refuses unlisted repos and empty allowlist', () => {
    assert.throws(() => validateRepo(cfg, 'other/repo'), ToolError);
    assert.throws(() => validateRepo(loadConfig({}), 'kitepon/a'), /ALLOWED_REPOS is empty/);
  });

  it('refuses malformed repo names', () => {
    assert.throws(() => validateRepo(cfg, 'kitepon/..'), ToolError);
    assert.throws(() => validateRepo(cfg, 'badrepo'), ToolError);
  });
});

describe('validateBranchName & validateTargetBranch', () => {
  it('accepts normal feature branches', () => {
    assert.equal(validateTargetBranch('feat/patch-engine', 'main'), 'feat/patch-engine');
    assert.equal(validateBranchName('main'), 'main');
  });

  it('hard-refuses main, master, and custom default_branch', () => {
    assert.throws(() => validateTargetBranch('main'), /protected branch/);
    assert.throws(() => validateTargetBranch('MASTER'), /protected branch/);
    assert.throws(() => validateTargetBranch('develop', 'develop'), /default branch/);
  });

  it('refuses invalid git ref syntax', () => {
    for (const bad of ['-flag', 'a..b', 'a//b', 'a/.hidden', 'a.lock', 'a b', 'a@{0}', '/lead', 'trail/']) {
      assert.throws(() => validateBranchName(bad), ToolError, `expected reject for ${bad}`);
    }
  });
});

describe('validatePath', () => {
  it('accepts normal relative paths and terminal non-dot diagram files matching *secret*', () => {
    assert.equal(validatePath(cfg, 'src/server/http.ts'), 'src/server/http.ts');
    assert.equal(validatePath(cfg, 'src/secret-request.machine.json'), 'src/secret-request.machine.json');
    assert.equal(validatePath(cfg, 'docs/architecture/modules/secrets.c4'), 'docs/architecture/modules/secrets.c4');
  });

  it('refuses traversal, absolute paths, dot-prefixed diagrams, operator overrides, and secret paths', () => {
    for (const bad of [
      '/etc/passwd',
      '../outside',
      'a/../b',
      '.env',
      'config/.env.production',
      'certs/server.key',
      'certs/ca.pem',
      'my-secret-file.txt',
      'credentials.json',
      '.secret.c4',
      '.secret.machine.json',
      'secrets/foo.machine.json',
      'secret.c4/notes.txt',
      '.env.secret.machine.json',
      '.env.c4',
      'id_rsa_secret.machine.json',
      'id_ed25519.c4',
      'a\\b',
    ]) {
      assert.throws(() => validatePath(cfg, bad), ToolError, `expected reject for ${bad}`);
    }
    assert.equal(DIAGRAM_FILE_EXT.test('.c4'), false);
    assert.equal(DIAGRAM_FILE_EXT.test('.machine.json'), false);
    assert.equal(DIAGRAM_FILE_EXT.test('.secret.c4'), false);
    assert.equal(DIAGRAM_FILE_EXT.test('.secret.machine.json'), false);
    const customCfg = loadConfig({ ALLOWED_REPOS: 'kitepon/*', REPOPATCH_SECRET_PATTERNS: '*custom*' });
    assert.throws(() => validatePath(customCfg, 'src/custom-secret.machine.json'), ToolError);
  });
});

describe('applyEdits', () => {
  it('applies sequential unique edits', () => {
    const src = 'const a = 1;\nconst b = 2;\nconst c = 3;\n';
    const res = applyEdits('a.ts', src, [
      { old_text: 'const b = 2;', new_text: 'const b = 20;\nconst b2 = 21;' },
      { old_text: 'const b2 = 21;\nconst c = 3;', new_text: 'const b2 = 21;\nconst c = 30;' },
    ]);
    assert.equal(res.content, 'const a = 1;\nconst b = 20;\nconst b2 = 21;\nconst c = 30;\n');
    assert.ok(res.addedLines > 0 && res.removedLines > 0);
  });

  it('refuses when old_text is not found', () => {
    assert.throws(
      () => applyEdits('a.ts', 'hello world', [{ old_text: 'missing', new_text: 'x' }]),
      /not found/
    );
  });

  it('refuses when old_text matches multiple times', () => {
    assert.throws(
      () => applyEdits('a.ts', 'foo\nfoo\nfoo', [{ old_text: 'foo', new_text: 'bar' }]),
      /matched 3 times/
    );
  });
});

describe('validateChanges', () => {
  it('enforces max files, duplicate paths, and file size caps', () => {
    assert.throws(
      () =>
        validateChanges(cfg, [
          { path: 'a.txt', action: 'create', content: '1' },
          { path: 'b.txt', action: 'create', content: '2' },
          { path: 'c.txt', action: 'create', content: '3' },
          { path: 'd.txt', action: 'create', content: '4' },
        ]),
      /too many files/
    );
    assert.throws(
      () =>
        validateChanges(cfg, [
          { path: 'a.txt', action: 'create', content: '1' },
          { path: 'A.txt', action: 'delete' },
        ]),
      /duplicate path/
    );
    assert.throws(
      () => validateChanges(cfg, [{ path: 'big.txt', action: 'create', content: 'x'.repeat(2000) }]),
      /exceeds max size/
    );
  });
});
