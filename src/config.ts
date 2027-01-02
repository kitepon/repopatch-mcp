/**
 * Environment configuration: allowlist, auth-module items, caps, and secret-path patterns. Pure functions only.
 */

import { resolve } from 'node:path';

export type Caps = {
  maxFilesPerCommit: number;
  maxFileBytes: number;
  maxTotalBytes: number;
};

export type Config = {
  /** `owner/name` or `owner/*` in original case for display. Empty = refuse every repo. */
  allowed: string[];
  /** Lower-cased owner -> owner as written and auth-module http item name. */
  moduleItems: Map<string, { owner: string; item: string }>;
  /** Auth-module caller socket (REPOPATCH_AUTH_SOCKET); module mode sends its http op here. */
  authSocket?: string;
  /** Direct-mode GitHub PAT for owners not in moduleItems. */
  githubToken?: string;
  /** GitHub REST API origin (default https://api.github.com). */
  githubApiBase: string;
  dataDir: string;
  secretPatterns: SecretPatternRule[];
  caps: Caps;
};

export type SecretPatternRule = { regex: RegExp; exemptDiagramFile: boolean };

/** Non-dot stem required (C6): blocks `.c4`, `.machine.json`, `.secret.c4`, `.secret.machine.json`. */
export const DIAGRAM_FILE_EXT = /^(?!\.).+\.(?:c4|machine\.json)$/iu;

export const ALWAYS_SECRET_PATTERNS = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  'id_rsa*',
  'id_ed25519*',
  '*.p12',
  '*.pfx',
  'credentials.json',
];

export const KEYWORD_SECRET_PATTERNS = ['*secret*'];

export const DEFAULT_SECRET_PATTERNS = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*secret*',
  'id_rsa*',
  'id_ed25519*',
  '*.p12',
  '*.pfx',
  'credentials.json',
];

// Aligned 1:1 with BellTeam src/member-secrets.mjs private-key content guard.
const KEY_BREAK = String.raw`(?:\r?\n|(?:\\+r)?\\+n)[+\- ]?[ \t]*`;
const PRIVATE_KEY_RE = new RegExp(
  String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[ \t]*(?:${KEY_BREAK}(?:[A-Za-z][A-Za-z0-9-]*: [^\r\n]*)?)*${KEY_BREAK}[A-Za-z0-9+/]{16,}`,
  'u'
);
export function hasPrivateKey(text: string): boolean {
  return PRIVATE_KEY_RE.test(text);
}

export const REPO_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;
const OWNER_WILDCARD = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/\*$/;

const list = (raw: string | undefined): string[] =>
  (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

function int(env: NodeJS.ProcessEnv, key: string, fallback: number, min = 1): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${key} must be an integer >= ${min}`);
  return n;
}

/** `*` and `?` wildcards, everything else literal, whole-string, case-insensitive. */
export function globToRegExp(glob: string): RegExp {
  const body = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`, 'i');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const allowed = list(env.ALLOWED_REPOS);
  for (const entry of allowed) {
    if (!REPO_NAME.test(entry) && !OWNER_WILDCARD.test(entry)) {
      throw new Error(`ALLOWED_REPOS: "${entry}" is not owner/name or owner/*`);
    }
  }
  const moduleItems = new Map<string, { owner: string; item: string }>();
  for (const entry of list(env.REPOPATCH_MODULE_ITEMS)) {
    const [owner = '', item = '', extra] = entry.split('=').map((s) => s.trim());
    if (
      extra !== undefined ||
      !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(owner) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(item)
    ) {
      throw new Error(`REPOPATCH_MODULE_ITEMS: "${entry}" is not owner=item`);
    }
    moduleItems.set(owner.toLowerCase(), { owner, item });
  }
  const githubApiBase = (env.GITHUB_API_BASE || 'https://api.github.com').trim().replace(/\/+$/, '');
  return {
    allowed,
    moduleItems,
    authSocket: env.REPOPATCH_AUTH_SOCKET || undefined,
    githubToken: env.GITHUB_TOKEN || undefined,
    githubApiBase,
    dataDir: resolve(env.REPOPATCH_DATA_DIR || './data'),
    secretPatterns: [
      ...ALWAYS_SECRET_PATTERNS.map((g) => ({ regex: globToRegExp(g), exemptDiagramFile: false })),
      ...KEYWORD_SECRET_PATTERNS.map((g) => ({ regex: globToRegExp(g), exemptDiagramFile: true })),
      ...list(env.REPOPATCH_SECRET_PATTERNS).map((g) => ({ regex: globToRegExp(g), exemptDiagramFile: false })),
    ],
    caps: {
      maxFilesPerCommit: int(env, 'REPOPATCH_MAX_FILES_PER_COMMIT', 20),
      maxFileBytes: int(env, 'REPOPATCH_MAX_FILE_BYTES', 512 * 1024),
      maxTotalBytes: int(env, 'REPOPATCH_MAX_TOTAL_BYTES', 2 * 1024 * 1024),
    },
  };
}

/** The allowlist entry that admits `name` (exact entry first), or undefined. */
export function matchesAllowlist(allowed: string[], name: string): string | undefined {
  const lower = name.toLowerCase();
  const owner = lower.split('/')[0];
  return allowed.find((e) => e.toLowerCase() === lower) ?? allowed.find((e) => e.toLowerCase() === `${owner}/*`);
}

/** True when any path segment matches a secret pattern (*secret* exempt only for terminal non-dot .c4/.machine.json files). */
export function isSecretPath(patterns: readonly SecretPatternRule[], path: string, opts: { isDir?: boolean } = {}): boolean {
  const segments = path.split('/').filter((seg) => seg !== '');
  return segments.some((seg, i) => {
    const isDiagramTerminal = !opts.isDir && i === segments.length - 1 && DIAGRAM_FILE_EXT.test(seg);
    return patterns.some((rule) => rule.regex.test(seg) && !(rule.exemptDiagramFile && isDiagramTerminal));
  });
}
