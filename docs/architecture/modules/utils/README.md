# Module: `utils`

Owner: Sin (`bot-998a25a4`).
Source: `src/utils`.

## Provides
- `auth-module`: Unix-socket client (`callAuth`, `moduleHttp`) for BellTeam `auth-mediation`. Retries only when the request was never sent (`ENOENT`, `ECONNREFUSED`, pre-send timeout, or explicit `DOWN_MESSAGE`); timed-out non-idempotent HTTP writes (`POST`/`PATCH`/`PUT`) after send are never retried.
- `store-cipher` & `encrypted-json`: AES-256-GCM encrypted OAuth store persistence (`RPT1`).
