# Stage 1: Build TypeScript
FROM node:24-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --ignore-scripts || npm install --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Stage 2: Minimal production runtime (non-root)
FROM node:24-alpine AS runtime
ARG APP_VERSION=V-0.1
LABEL org.opencontainers.image.title="dsh-duckmap-telemetry-server" \
      org.opencontainers.image.version="${APP_VERSION}"
WORKDIR /app

ENV NODE_ENV=production \
    APP_VERSION=${APP_VERSION} \
    HOST=0.0.0.0 \
    PORT=8080 \
    METRICS_HOST=127.0.0.1 \
    METRICS_PORT=9090 \
    WAL_DIR=/var/lib/telemetry/wal

COPY package.json package-lock.json* ./
RUN (npm ci --omit=dev --ignore-scripts || npm install --omit=dev --ignore-scripts) \
    && npm cache clean --force \
    && mkdir -p /var/lib/telemetry/wal \
    && chown -R node:node /app /var/lib/telemetry

COPY --from=builder --chown=node:node /app/dist ./dist

USER node

EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
