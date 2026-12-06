/**
 * Cloudflare Access gate for /authorize. Verifies Cf-Access-Jwt-Assertion (RFC 7519) against the team JWKS.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

export type AccessVerifier = (jwt: string) => Promise<string>;

export type AccessConfig = {
  teamDomain: string;
  aud: string;
  emails: string[];
  jwks?: JWTVerifyGetKey;
};

export function accessConfigFromEnv(env: NodeJS.ProcessEnv): AccessConfig | undefined {
  const teamDomain = (env.REPOPATCH_ACCESS_TEAM_DOMAIN ?? '').trim().replace(/^https:\/\//, '').replace(/\/+$/, '');
  const aud = (env.REPOPATCH_ACCESS_AUD ?? '').trim();
  if (!teamDomain && !aud) return undefined;
  if (!teamDomain || !aud) {
    throw new Error('REPOPATCH_ACCESS_TEAM_DOMAIN and REPOPATCH_ACCESS_AUD must be set together');
  }
  const emails = (env.REPOPATCH_ACCESS_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return { teamDomain, aud, emails };
}

export function makeAccessVerifier(cfg: AccessConfig): AccessVerifier {
  const issuer = `https://${cfg.teamDomain}`;
  const jwks = cfg.jwks ?? createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
  return async (jwt) => {
    const { payload } = await jwtVerify(jwt, jwks, { issuer, audience: cfg.aud });
    const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
    if (cfg.emails.length && !cfg.emails.includes(email)) throw new Error('Access identity not allowed');
    return email;
  };
}
