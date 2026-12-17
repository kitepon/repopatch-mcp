/**
 * Client for the BellTeam authentication module's caller socket (wrap/unwrap and http op).
 * Wire: one JSON line per connection, answer is one JSON line, then the module closes.
 */

import { connect } from 'node:net';

export type AuthHttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT';

export type AuthRequest =
  | { op: 'wrap' | 'unwrap'; name: string; data: string; aad?: string }
  | {
      op: 'http';
      name: string;
      method: AuthHttpMethod;
      path: string;
      headers: Record<string, string>;
      body?: string;
    };

type Answer = {
  outcome?: string;
  error?: string;
  data?: string;
  status?: number;
  body?: string;
  truncated?: boolean;
};

const RETRY_BACKOFF_MS = [500, 1000, 2000];
const DOWN_MESSAGE = 'The authentication module is not running.';

class ModuleDown extends Error {}

function isNonIdempotent(request: AuthRequest): boolean {
  return request.op === 'http' && request.method !== 'GET';
}

function once(socketPath: string, request: AuthRequest, timeoutMs: number): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    let buf = '';
    let sent = false;
    const fail = (err: Error) => {
      sock.destroy();
      reject(err);
    };
    sock.setTimeout(timeoutMs, () => {
      // Never retry a non-idempotent HTTP write (POST/PATCH/PUT) after the request was already sent.
      if (sent && isNonIdempotent(request)) {
        fail(new Error('auth module: timed out after sending request'));
      } else {
        fail(new ModuleDown('auth module: timed out'));
      }
    });
    sock.on('connect', () => {
      sent = true;
      sock.write(JSON.stringify(request) + '\n');
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
    });
    sock.on('error', (err: NodeJS.ErrnoException) => {
      fail(
        err.code === 'ENOENT' || err.code === 'ECONNREFUSED'
          ? new ModuleDown(`auth module: socket unavailable (${err.code})`)
          : err
      );
    });
    sock.on('close', () => {
      let res: Answer;
      try {
        res = JSON.parse(buf.split('\n')[0] ?? '');
      } catch {
        reject(new Error('auth module: unreadable answer'));
        return;
      }
      if (res.outcome === 'granted') {
        resolve(res);
      } else if (res.error === DOWN_MESSAGE) {
        reject(new ModuleDown(`auth module: ${DOWN_MESSAGE}`));
      } else {
        reject(new Error(`auth module: ${res.outcome ?? 'no outcome'}${res.error ? ` (${res.error})` : ''}`));
      }
    });
  });
}

type CallOptions = { backoffMs?: number[]; timeoutMs?: number };

async function ask(socketPath: string, request: AuthRequest, opts: CallOptions, timeoutMs: number): Promise<Answer> {
  const backoff = opts.backoffMs ?? RETRY_BACKOFF_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return await once(socketPath, request, opts.timeoutMs ?? timeoutMs);
    } catch (err) {
      if (!(err instanceof ModuleDown) || attempt >= backoff.length) throw err;
      await new Promise((r) => setTimeout(r, backoff[attempt]));
    }
  }
}

/** Sends one wrap/unwrap request. Returns the base64 answer. */
export async function callAuth(socketPath: string, request: AuthRequest, opts: CallOptions = {}): Promise<string> {
  const res = await ask(socketPath, request, opts, 10_000);
  if (typeof res.data !== 'string') throw new Error('auth module: unreadable answer');
  return res.data;
}

export type ModuleResponse = { status: number; body: Buffer; truncated: boolean };

/** HTTP call through the module's http op (`http <item>`). `body` is UTF-8 JSON string encoded as base64 on the wire. */
export async function moduleHttp(
  socketPath: string,
  item: string,
  req: {
    method: AuthHttpMethod;
    path: string;
    accept?: string;
    body?: string;
  },
  opts: CallOptions = {}
): Promise<ModuleResponse> {
  const headers: Record<string, string> = {
    accept: req.accept ?? 'application/vnd.github+json',
    'user-agent': 'repopatch-mcp',
  };
  if (req.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const payload: AuthRequest = {
    op: 'http',
    name: item,
    method: req.method,
    path: req.path,
    headers,
    ...(req.body !== undefined ? { body: Buffer.from(req.body, 'utf8').toString('base64') } : {}),
  };
  const res = await ask(socketPath, payload, opts, 60_000);
  if (typeof res.status !== 'number' || typeof res.body !== 'string') {
    throw new Error('auth module: unreadable answer');
  }
  return { status: res.status, body: Buffer.from(res.body, 'base64'), truncated: res.truncated === true };
}
