# syntax=docker/dockerfile:1
FROM node:22.23.5-alpine3.25 AS node-base
WORKDIR /app

FROM node-base AS builder-server
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.server.json ./
COPY src/ ./src/
RUN npm run build:server && npm prune --omit=dev

FROM node-base AS builder-web
COPY src/core/ ./src/core/
COPY src/data/ ./src/data/
COPY web/package.json web/package-lock.json ./web/
RUN npm --prefix web ci
COPY web/index.html web/tsconfig.json web/vite.config.ts ./web/
COPY web/public/ ./web/public/
COPY web/src/ ./web/src/
RUN npm --prefix web run build

FROM node-base AS runtime-server
ARG ENABLE_BMB_PYTHON=0
RUN --mount=type=bind,source=tools,target=/tmp/qot-tools \
    if [ "$ENABLE_BMB_PYTHON" = "1" ]; then \
      apk add --no-cache python3 && cp -R /tmp/qot-tools /app/tools || exit 1; \
    fi
RUN mkdir -p /app/data /app/.cache && chown 10001:10001 /app/data /app/.cache
COPY --from=builder-server /app/package.json ./package.json
COPY --from=builder-server /app/node_modules ./node_modules
COPY --from=builder-server /app/dist ./dist
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 WITH_WEB=0
USER 10001:10001
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r => { if (!r.ok) process.exitCode = 1; }).catch(() => { process.exitCode = 1; });"
CMD ["node", "dist/server/index.js"]

FROM nginxinc/nginx-unprivileged:1.27-alpine AS runtime-web
COPY --from=builder-web /app/web/dist/ /usr/share/nginx/html/
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
USER 101:101
