# syntax=docker/dockerfile:1
#
# Bike4Mind relay image. Build from the repository root:
#   docker build -f apps/relay/Dockerfile -t b4m-relay .
# The runtime image holds Node and one bundled file; no package manager, no sources.

ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-alpine AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /repo
# Only what the relay's install graph needs: root manifests, the lockfile, and the relay plus the
# two workspace packages its dev tooling links. pnpm hashes every patch file during install.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY patches ./patches
COPY packages/tsgo/package.json packages/tsgo/
COPY packages/typescript-config ./packages/typescript-config
COPY apps/relay/package.json apps/relay/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts --filter @bike4mind/relay
COPY apps/relay/tsconfig.json apps/relay/
COPY apps/relay/src apps/relay/src
RUN pnpm --filter @bike4mind/relay bundle

FROM node:${NODE_VERSION}-alpine
ENV NODE_ENV=production RELAY_PORT=8080
WORKDIR /app
COPY --from=build --chown=node:node /repo/apps/relay/dist/relay.mjs ./relay.mjs
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${RELAY_PORT}/health" || exit 1
CMD ["node", "relay.mjs"]
