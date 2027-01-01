# syntax=docker/dockerfile:1

FROM node:26.13.0-bookworm-slim AS builder
WORKDIR /app
ENV PNPM_HOME=/pnpm \
    COREPACK_HOME=/pnpm/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false \
    PATH=/pnpm:$PATH

RUN mkdir -p /pnpm \
    && npm install --global corepack@0.36.0 \
    && corepack enable

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY apps/mcp/package.json ./apps/mcp/
COPY apps/mcp/tsdown.config.ts ./apps/mcp/
COPY packages/db/package.json ./packages/db/
COPY packages/date-utils/package.json ./packages/date-utils/
COPY packages/analytics/package.json ./packages/analytics/

RUN package_manager=$(node -p "require('./package.json').packageManager") \
    && corepack prepare "$package_manager" --activate \
    && pnpm install --frozen-lockfile --filter "@mf-dashboard/mcp..." --ignore-scripts

COPY . .
RUN pnpm --filter "@mf-dashboard/mcp" build \
    && pnpm --filter "@mf-dashboard/mcp" --prod deploy --ignore-scripts /out \
    && cp apps/mcp/dist/index.cjs /out/dist/index.cjs

FROM node:26.13.0-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder --chown=node:node /out/ ./
LABEL org.opencontainers.image.source="https://github.com/fohte/mf-dashboard"
USER node
CMD ["node", "dist/index.cjs"]
