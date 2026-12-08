/**
 * RepoPatch MCP server - Streamable HTTP transport (stateless).
 */

import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import express, { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { loadConfig, type Config } from '../config.js';
import { HttpGitHubClient, type GitHubClient } from '../github/client.js';
import { registerTools, SERVER_INSTRUCTIONS } from '../tools/register.js';
import { StoreCipher } from '../utils/store-cipher.js';
import { accessConfigFromEnv, makeAccessVerifier, type AccessConfig } from './cf-access.js';
import { mountOAuth, parseAllowedRedirectUris, publicOrigin, sha256Hex } from './oauth.js';

export const DEFAULT_PORT = 39231;

export type HttpAppOptions = {
  config?: Config;
  github?: GitHubClient;
  /** Plain token, for tests only; production gives REPOPATCH_TOKEN_SHA256. */
  authToken?: string;
  publicUrl?: string;
  disableOAuthRateLimit?: boolean;
  oauthStorePath?: string;
  cipher?: StoreCipher;
  access?: AccessConfig;
  allowedRedirectUris?: string[];
};

const jsonRpcError = (code: number, message: string) => ({
  jsonrpc: '2.0' as const,
  error: { code, message },
  id: null,
});

export function createHttpApp(options: HttpAppOptions = {}): express.Express {
  const config = options.config ?? loadConfig();
  const github = options.github ?? new HttpGitHubClient(config);
  const tokenSha256 =
    options.authToken !== undefined
      ? options.authToken
        ? sha256Hex(options.authToken)
        : ''
      : (process.env.REPOPATCH_TOKEN_SHA256 ?? '').trim().toLowerCase();
  if (tokenSha256 && !/^[0-9a-f]{64}$/.test(tokenSha256)) {
    throw new Error('REPOPATCH_TOKEN_SHA256 must be 64 hex characters (SHA-256 of the token)');
  }
  const publicUrl = publicOrigin(
    options.publicUrl ?? process.env.REPOPATCH_PUBLIC_URL ?? `http://localhost:${process.env.PORT || DEFAULT_PORT}`
  );

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '4mb' }));

  if (tokenSha256) {
    mountOAuth(app, {
      publicUrl,
      mcpTokenSha256: tokenSha256,
      disableRateLimit: options.disableOAuthRateLimit,
      storePath: options.oauthStorePath || join(config.dataDir, 'oauth.enc'),
      cipher: options.cipher ?? StoreCipher.fromEnv(config.dataDir),
      accessVerifier: (() => {
        const cfg = options.access ?? accessConfigFromEnv(process.env);
        return cfg ? makeAccessVerifier(cfg) : undefined;
      })(),
      allowedRedirectUris:
        options.allowedRedirectUris ?? parseAllowedRedirectUris(process.env.REPOPATCH_OAUTH_ALLOWED_REDIRECT_URIS),
    });
  } else if (options.authToken === undefined) {
    console.warn('[repopatch-mcp] WARNING: No REPOPATCH_TOKEN_SHA256 set. The MCP endpoint is completely open!');
  }

  app.post('/mcp', async (req: Request, res: Response) => {
    let server: McpServer | undefined;
    let transport: StreamableHTTPServerTransport | undefined;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      if (transport) void transport.close();
      if (server) void server.close();
    };
    try {
      server = new McpServer(
        {
          name: 'repopatch-mcp',
          version: '0.1.0',
          description:
            'Preferred write-scoped MCP server for targeted diff commits and pull requests on ALLOWED_REPOS',
        },
        {
          instructions: SERVER_INSTRUCTIONS,
        }
      );
      registerTools(server, { cfg: config, github });
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.once('close', close);
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('[repopatch-mcp] MCP request failed:', error);
      if (!res.headersSent) {
        res.status(500).json(jsonRpcError(-32603, 'Internal server error'));
      }
      close();
    }
  });

  app.get('/mcp', (_req: Request, res: Response) => {
    res.status(405).json(jsonRpcError(-32000, 'Method not allowed.'));
  });

  app.delete('/mcp', (_req: Request, res: Response) => {
    res.status(405).json(jsonRpcError(-32000, 'Method not allowed.'));
  });

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'repopatch-mcp' });
  });

  return app;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  return Boolean(entry && import.meta.url === pathToFileURL(resolve(entry)).href);
}

if (isDirectRun()) {
  const tokenSha256 = (process.env.REPOPATCH_TOKEN_SHA256 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(tokenSha256)) {
    console.error('[repopatch-mcp] REPOPATCH_TOKEN_SHA256 must be a 64-hex SHA-256 digest. Refusing to start.');
    process.exit(1);
  }
  const config = loadConfig();
  const app = createHttpApp({ config });
  const port = Number(process.env.PORT || DEFAULT_PORT);
  app.listen(port, '0.0.0.0', () => {
    console.log(
      `[repopatch-mcp] listening on :${port} (allowed: ${config.allowed.join(', ') || 'NONE'})`
    );
  });
}
