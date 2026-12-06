#!/bin/bash
# RepoPatch deploy over ssh to a Docker host. Run from a checkout of the commit to ship.
# Usage: DEPLOY_HOST=<ssh destination> DEPLOY_PUBLIC_URL=https://<your-host> [DEPLOY_DIR=repopatch-mcp] \
#          deploy/deploy.sh <name> <change-id>
set -euo pipefail
NAME=${1:?usage: deploy.sh <name> <change-id>}; APPROVAL=${2:?change id required}
[[ $NAME =~ ^[a-z0-9-]+$ ]] || { echo "name: lowercase letters, digits and '-' only" >&2; exit 2; }
ROOT=$(cd "$(dirname "$0")/.." && pwd); cd "$ROOT"
H=${DEPLOY_HOST:?set DEPLOY_HOST to the ssh destination}; DIR=${DEPLOY_DIR:-repopatch-mcp}
URL=${DEPLOY_PUBLIC_URL:?set DEPLOY_PUBLIC_URL to the public origin, e.g. https://repopatch.example.com}
[[ $DIR =~ ^[A-Za-z0-9._-]+$ ]] || { echo "DEPLOY_DIR: one folder name (letters, digits, '._-')" >&2; exit 2; }
[[ $URL =~ ^https?://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || { echo "DEPLOY_PUBLIC_URL: scheme://host[:port] only" >&2; exit 2; }
SHA=$(git rev-parse --short HEAD); TAG=pre-$NAME-$(date +%Y%m%d)
S() { ssh -o BatchMode=yes "$H" "$@"; }
echo "deploy: host=$H name=$NAME commit=$SHA tag=$TAG change=$APPROVAL"

OUT=$(S "TAG=$TAG bash -s" <<'TAGSTEP'
set -euo pipefail
docker image inspect "repopatch-mcp:$TAG" >/dev/null 2>&1 && { echo "ABORT: tag $TAG already exists" >&2; exit 2; }
if docker image inspect repopatch-mcp:latest >/dev/null 2>&1; then
  docker tag repopatch-mcp:latest "repopatch-mcp:$TAG"; echo "rollback=repopatch-mcp:$TAG"
else
  echo "first deploy: no image to tag"
fi
TAGSTEP
)
echo "$OUT"
if [[ $OUT == *rollback=* ]]; then
  BACK="ssh $H \"bash -lc 'cd ~/$DIR && docker tag repopatch-mcp:$TAG repopatch-mcp:latest && ./deploy/compose.sh up -d --no-build'\""
else
  BACK="ssh $H \"bash -lc 'cd ~/$DIR && ./deploy/compose.sh down'\""
fi

A=$(mktemp); trap 'rm -f "$A"' EXIT
git archive --format=tar -o "$A" HEAD Dockerfile .dockerignore docker-compose.yml package.json package-lock.json tsconfig.json src deploy/compose.sh
S "mkdir -p ~/$DIR && cd ~/$DIR && rm -rf src && tar xf - && echo $SHA > DEPLOYED_COMMIT" < "$A"

S "bash -lc 'cd ~/$DIR && ./deploy/compose.sh build --pull && ./deploy/compose.sh up -d'"

accept() { S "URL=$URL bash -s" <<'ACC'
set -e
st() { docker inspect --format '{{.State.Health.Status}}' repopatch-mcp; }
for i in $(seq 1 24); do [ "$(st)" = healthy ] && break; sleep 5; done
[ "$(st)" = healthy ] || { echo "container not healthy: $(st)" >&2; exit 1; }
c() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
for B in http://127.0.0.1:39231 "$URL"; do
  [ "$(c "$B/health")" = 200 ] && [ "$(c -X POST "$B/mcp")" = 401 ] && [ "$(c "$B/.well-known/oauth-authorization-server")" = 200 ] \
    && curl -s "$B/.well-known/oauth-authorization-server" | grep -qF "\"issuer\":\"$URL" \
    || { echo "accept failed at $B" >&2; exit 1; }
done
echo "accept: healthy; health 200, /mcp 401, oauth 200 with the public issuer (local and public)"
ACC
}
accept || { echo "ACCEPT-FAIL: not pruned. Roll back: $BACK" >&2; exit 1; }

if S "TAG=$TAG bash -s" <<'PRUNE'
set -euo pipefail
for t in $(docker images repopatch-mcp --format '{{.Tag}}' | grep '^pre-' | grep -vxF "$TAG" || true); do docker rmi "repopatch-mcp:$t"; done
echo "prune ok"
PRUNE
then echo "DEPLOY-OK commit=$SHA rollback: $BACK"
else echo "DEPLOY-OK but PRUNE-FAILED: service is fine; check docker images repopatch-mcp by hand" >&2; exit 3
fi
