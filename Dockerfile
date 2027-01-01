# Two images from one build:
#   backend (the default)  the self-hosted backend, for production or the quickstart
#   demo                   the quickstart's sample services and a pre-connected dashboard
#
#   docker build -t bugbuster-backend .
#   docker compose up            # both, plus MongoDB: see docker-compose.yml

FROM node:22-slim AS build
WORKDIR /repo
# mongodb-memory-server (tests only) would otherwise download a whole MongoDB while installing.
ENV MONGOMS_DISABLE_POSTINSTALL=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/types/package.json packages/types/
COPY packages/sdk-node/package.json packages/sdk-node/
COPY packages/backend/package.json packages/backend/
RUN pnpm install --frozen-lockfile --filter bugbuster --filter "@bugbusterhq/backend..." --filter "@bugbusterhq/sdk-node..."
COPY packages/types packages/types
COPY packages/sdk-node packages/sdk-node
COPY packages/backend packages/backend
RUN pnpm --filter "@bugbusterhq/backend..." --filter "@bugbusterhq/sdk-node..." run build
RUN pnpm --filter @bugbusterhq/backend deploy --prod --legacy /out/backend \
 && pnpm --filter @bugbusterhq/sdk-node deploy --prod --legacy /out/sdk-node

FROM node:22-slim AS demo
ENV NODE_ENV=production
WORKDIR /demo
# The same layout as the repo, so the examples' relative imports work unchanged.
COPY --from=build /out/sdk-node packages/sdk-node
COPY packages/dashboard/src/index.html packages/dashboard/src/index.html
COPY examples/root-cause-demo examples/root-cause-demo
COPY examples/quickstart examples/quickstart
USER node
EXPOSE 5173
CMD ["node", "examples/quickstart/start.mjs"]

FROM node:22-slim AS backend
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --from=build /out/backend ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=5s --timeout=3s --start-period=20s --retries=5 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/openapi.json`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/index.js"]
