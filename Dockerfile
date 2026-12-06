# syntax=docker/dockerfile:1
# Multi-stage build for repopatch-mcp

FROM node:22-alpine AS builder
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# --- Runtime image ---
FROM node:22-alpine AS runtime
LABEL io.modelcontextprotocol.server.name="io.github.kitepon/repopatch-mcp"
LABEL org.opencontainers.image.source="https://github.com/kitepon/repopatch-mcp"
LABEL org.opencontainers.image.licenses="MIT"
WORKDIR /app

ARG NODE_MIN_VERSION=22.23.4
RUN apk upgrade --no-cache ca-certificates ca-certificates-bundle \
 && node -e "const n=process.versions.node.split('.').map(Number),m=process.argv[1].split('.').map(Number);for(let i=0;i<3;i++){if(n[i]>m[i])process.exit(0);if(n[i]<m[i]){console.error('node '+process.versions.node+' < '+process.argv[1]+' (rebuild with --pull)');process.exit(1)}}" "$NODE_MIN_VERSION"

RUN addgroup -S mcp && adduser -S mcp -G mcp

COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist

# OAuth store and wrapped store key (mounted as a volume)
RUN mkdir -p /data && chown -R mcp:mcp /data /app
VOLUME ["/data"]

USER mcp

ENV NODE_ENV=production
ENV REPOPATCH_DATA_DIR=/data
ENV PORT=39231

EXPOSE 39231

CMD ["node", "dist/server/http.js"]
