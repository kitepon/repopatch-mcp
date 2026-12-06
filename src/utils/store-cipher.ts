/**
 * Encryption of the OAuth store (oauth.enc) with ONE data key.
 * Key source: REPOPATCH_AUTH_SOCKET (wrapped by BellTeam auth module) or REPOPATCH_STORE_KEY (base64, 32 bytes).
 *
 * File layout: "RPT1" (4) + iv (12) + tag (16) + AES-256-GCM ciphertext.
 */

import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { readFile, writeFile, mkdir, link, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { callAuth } from './auth-module.js';

const MAGIC = Buffer.from('RPT1');
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const KEY_AAD = 'repopatch-mcp:store-key';

const hasMagic = (data: Buffer): boolean => data.subarray(0, MAGIC.length).equals(MAGIC);

export class StoreCipher {
  private key: Promise<Buffer> | undefined;

  constructor(private readonly loadKey: () => Promise<Buffer>) {}

  static fixed(key: Buffer): StoreCipher {
    if (key.length !== KEY_LENGTH) throw new Error('store cipher: key must be 32 bytes');
    return new StoreCipher(async () => key);
  }

  static fromModule(opts: { blobPath: string; socketPath: string; keyName?: string; backoffMs?: number[] }): StoreCipher {
    return new StoreCipher(() => moduleKey(opts));
  }

  static fromEnv(dataDir: string, env: NodeJS.ProcessEnv = process.env): StoreCipher {
    if (env.REPOPATCH_AUTH_SOCKET) {
      return StoreCipher.fromModule({
        blobPath: join(dataDir, 'store-key.json'),
        socketPath: env.REPOPATCH_AUTH_SOCKET,
        keyName: env.REPOPATCH_WRAP_KEY_NAME || undefined,
      });
    }
    if (env.REPOPATCH_STORE_KEY) {
      const key = Buffer.from(env.REPOPATCH_STORE_KEY, 'base64');
      if (key.length !== KEY_LENGTH) throw new Error('REPOPATCH_STORE_KEY must be base64 of exactly 32 bytes');
      return StoreCipher.fixed(key);
    }
    return new StoreCipher(async () => {
      throw new Error('oauth store: set REPOPATCH_STORE_KEY (base64, 32 bytes) or REPOPATCH_AUTH_SOCKET');
    });
  }

  private getKey(): Promise<Buffer> {
    if (!this.key) {
      this.key = this.loadKey().catch((err) => {
        this.key = undefined;
        throw err;
      });
    }
    return this.key;
  }

  async encrypt(plain: Buffer): Promise<Buffer> {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv('aes-256-gcm', await this.getKey(), iv);
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ct]);
  }

  async decrypt(data: Buffer): Promise<Buffer> {
    if (!hasMagic(data)) throw new Error('store: unrecognized file format');
    if (data.length < MAGIC.length + IV_LENGTH + TAG_LENGTH) throw new Error('store: encrypted file is truncated');
    const iv = data.subarray(MAGIC.length, MAGIC.length + IV_LENGTH);
    const tag = data.subarray(MAGIC.length + IV_LENGTH, MAGIC.length + IV_LENGTH + TAG_LENGTH);
    const ct = data.subarray(MAGIC.length + IV_LENGTH + TAG_LENGTH);
    const decipher = createDecipheriv('aes-256-gcm', await this.getKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  }
}

type KeyBlob = { v: 1; name: string; blob: string };

async function readBlob(path: string): Promise<KeyBlob | undefined> {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as Partial<KeyBlob>;
    if (raw.v !== 1 || typeof raw.name !== 'string' || typeof raw.blob !== 'string') {
      throw new Error('store key: unrecognized blob file');
    }
    return raw as KeyBlob;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

async function unwrapKey(opts: { socketPath: string; backoffMs?: number[] }, b: KeyBlob): Promise<Buffer> {
  const data = await callAuth(opts.socketPath, { op: 'unwrap', name: b.name, data: b.blob, aad: KEY_AAD }, opts);
  const key = Buffer.from(data, 'base64');
  if (key.length !== KEY_LENGTH) throw new Error('store key: unwrapped key has the wrong length');
  return key;
}

async function moduleKey(opts: { blobPath: string; socketPath: string; keyName?: string; backoffMs?: number[] }): Promise<Buffer> {
  const existing = await readBlob(opts.blobPath);
  if (existing) return unwrapKey(opts, existing);

  if (!opts.keyName) throw new Error('store key: no blob file yet and REPOPATCH_WRAP_KEY_NAME is not set');
  const key = randomBytes(KEY_LENGTH);
  const blob = await callAuth(
    opts.socketPath,
    { op: 'wrap', name: opts.keyName, data: key.toString('base64'), aad: KEY_AAD },
    opts
  );
  const body: KeyBlob = { v: 1, name: opts.keyName, blob };
  await mkdir(dirname(opts.blobPath), { recursive: true, mode: 0o700 });
  const tmp = `${opts.blobPath}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(body), { mode: 0o600 });
  try {
    await link(tmp, opts.blobPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return unwrapKey(opts, (await readBlob(opts.blobPath))!);
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
  return key;
}
